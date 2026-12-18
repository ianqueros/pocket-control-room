import json
import re
from collections import deque
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from hmac import compare_digest
from math import ceil
from pathlib import Path
from time import monotonic
from typing import Annotated, Any, cast

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from webauthn import (
    generate_authentication_options,
    generate_registration_options,
    options_to_json,
    verify_authentication_response,
    verify_registration_response,
)
from webauthn.helpers import (
    base64url_to_bytes,
    parse_authentication_credential_json,
    parse_client_data_json,
    parse_registration_credential_json,
)
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import (
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from pocket.api.dependencies import Resources
from pocket.config import Settings
from pocket.domain.auth import (
    CHALLENGE_TTL,
    Ceremony,
    SessionTokens,
    Zone,
    password_bytes,
    verify_password,
)
from pocket.store.auth import AuthStore, auth_account
from pocket.store.models import AuthCredential

MAX_BODY_BYTES = 32 * 1024
CHALLENGE_TIMEOUT_MS = int(CHALLENGE_TTL.total_seconds() * 1000)
HEX_TOKEN = re.compile(rb"[0-9a-f]{64}")
GATEWAY_PROOF_HEADER = b"x-pocket-gateway-proof"
ZONE_HEADER = b"x-pocket-zone"
OWNER_HEADER = b"tailscale-user-login"
GATEWAY_HEADERS = frozenset((GATEWAY_PROOF_HEADER, ZONE_HEADER, OWNER_HEADER))
REPORT_POST = re.compile(r"/api/reports/[^/]+")
ZONES: dict[bytes, Zone] = {b"public": "public", b"private": "private"}
AUTH_PREFIX = "/api/auth"
REGISTRATION = f"{AUTH_PREFIX}/register"
AUTH_RATES = {
    f"{REGISTRATION}/options": 15,
    f"{REGISTRATION}/verify": 15,
    f"{AUTH_PREFIX}/login/options": 30,
    f"{AUTH_PREFIX}/login/verify": 30,
    f"{AUTH_PREFIX}/password": 5,
    f"{AUTH_PREFIX}/refresh": 120,
    f"{AUTH_PREFIX}/logout": 120,
}
RATE_WINDOW = 60


def under(path: str, prefix: str) -> bool:
    return path == prefix or path.startswith(prefix + "/")


def cookie_name(zone: Zone, kind: str) -> str:
    return f"__Host-pocket-{zone}-{kind}"


@dataclass(frozen=True)
class AuthContext:
    zone: Zone
    authenticated: bool


def auth_context(request: Request) -> AuthContext:
    return cast(AuthContext, request.state.pocket_auth)


def load_report_token_hashes(path: Path) -> dict[str, bytes]:
    try:
        hashes = json.loads(path.read_bytes())
    except FileNotFoundError:
        return {}
    except ValueError:
        raise ValueError("Invalid report token hash policy") from None
    if not isinstance(hashes, dict):
        raise ValueError("Invalid report token hash policy")
    policy: dict[str, bytes] = {}
    for host, digest in hashes.items():
        if (
            not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", host)
            or not isinstance(digest, str)
            or not re.fullmatch(r"[0-9a-f]{64}", digest)
        ):
            raise ValueError("Invalid report token hash policy")
        policy[host] = bytes.fromhex(digest)
    if len(policy) != len(set(policy.values())):
        raise ValueError("Report hosts must use distinct tokens")
    return policy


def single_header(scope: Scope, header: bytes) -> bytes | None:
    found = None
    for name, value in scope["headers"]:
        if name.lower() == header:
            if found is not None:
                return None
            found = value
    return found


def reporter_host(scope: Scope, hashes: dict[str, bytes]) -> str | None:
    authorization = single_header(scope, b"authorization")
    if authorization is None:
        return None
    scheme, _, credentials = authorization.partition(b" ")
    if scheme.lower() != b"bearer" or not HEX_TOKEN.fullmatch(credentials):
        return None
    digest = sha256(credentials).digest()
    matched = None
    for host, token_hash in hashes.items():
        if compare_digest(digest, token_hash):
            matched = host
    return matched


class AccessControl:
    def __init__(self, app: ASGIApp, settings: Settings, store: AuthStore) -> None:
        self.app = app
        self.store = store
        self.owner_login = settings.owner_login.encode()
        self.worker_token = settings.worker_token.get_secret_value().encode()
        self.gateway_proof = settings.read_gateway_proof()
        self.origins = {
            "public": settings.public_origin.encode(),
            "private": settings.private_origin.encode(),
        }
        # One Pocket account; use bounded buckets without trusting client IP/forwarding headers.
        self.auth_attempts: dict[tuple[Zone, str], deque[float]] = {}

    def retry_after(self, zone: Zone, path: str) -> int:
        limit = AUTH_RATES.get(path)
        if limit is None:
            return 0
        key = (zone, path)
        window = self.auth_attempts.get(key)
        if window is None:
            window = self.auth_attempts[key] = deque()
        now = monotonic()
        while window and window[0] <= now - RATE_WINDOW:
            window.popleft()
        if len(window) >= limit:
            return ceil(window[0] + RATE_WINDOW - now)
        window.append(now)
        return 0

    async def authenticated(self, scope: Scope, zone: Zone) -> bool:
        if zone == "private" and self.is_owner(scope):
            return True
        access = Request(scope).cookies.get(cookie_name(zone, "access"))
        return await self.store.authenticated(zone, access)

    def is_owner(self, scope: Scope) -> bool:
        login = single_header(scope, OWNER_HEADER)
        return login is not None and compare_digest(login, self.owner_login)

    def worker_denial(self, scope: Scope) -> JSONResponse | None:
        scheme, _, credentials = (single_header(scope, b"authorization") or b"").partition(b" ")
        if scheme.lower() == b"bearer" and compare_digest(credentials, self.worker_token):
            return None
        return JSONResponse(
            {"detail": "Unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"}
        )

    async def auth_denial(self, scope: Scope, zone: Zone) -> JSONResponse | None:
        path, method = scope["path"], scope["method"]
        registration = under(path, REGISTRATION)
        if method == "POST" and single_header(scope, b"origin") != self.origins[zone]:
            return JSONResponse({"detail": "Invalid origin"}, status_code=403)
        authenticated = False
        if path == f"{AUTH_PREFIX}/session" or registration:
            authenticated = await self.authenticated(scope, zone)
            if registration and not authenticated:
                return JSONResponse({"detail": "Forbidden"}, status_code=403)
        if method == "POST" and (delay := self.retry_after(zone, path)):
            return JSONResponse(
                {"detail": "Too many authentication requests"},
                status_code=429,
                headers={"Retry-After": str(delay)},
            )
        scope.setdefault("state", {})["pocket_auth"] = AuthContext(zone, authenticated)
        return None

    async def denial(self, scope: Scope) -> JSONResponse | None:
        path, method = scope["path"], scope["method"]
        worker = path.startswith("/internal/worker/")
        # Direct worker calls carry only their bearer, not gateway-supplied identity.
        if worker and not any(name.lower() in GATEWAY_HEADERS for name, _ in scope["headers"]):
            return self.worker_denial(scope)

        proof = single_header(scope, GATEWAY_PROOF_HEADER)
        if proof is None or not compare_digest(proof, self.gateway_proof):
            return JSONResponse({"detail": "Missing or invalid gateway proof"}, status_code=403)
        zone = ZONES.get(single_header(scope, ZONE_HEADER) or b"")
        if zone is None:
            return JSONResponse({"detail": "Missing or invalid zone"}, status_code=403)
        if zone == "public" and any(
            under(path, prefix)
            for prefix in (REGISTRATION, f"{AUTH_PREFIX}/password", "/api/reports", "/internal")
        ):
            return JSONResponse({"detail": "Not found"}, status_code=404)
        if worker:
            return self.worker_denial(scope)
        # The report handler authenticates the reporter and checks its per-check host scope.
        if method == "POST" and REPORT_POST.fullmatch(path):
            return None
        if under(path, AUTH_PREFIX):
            return await self.auth_denial(scope, zone)
        if not await self.authenticated(scope, zone):
            return JSONResponse(
                {"detail": "Authentication required"}, status_code=401 if zone == "public" else 403
            )
        return None

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def no_cache(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "no-store"
            await send(message)

        denied = await self.denial(scope)
        await (self.app if denied is None else denied)(scope, receive, no_cache)


async def auth_json(request: Request) -> dict[str, Any]:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != (
        "application/json"
    ):
        raise HTTPException(415, "Expected application/json")
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > MAX_BODY_BYTES:
            raise HTTPException(413, "Authentication request is too large")
        body.extend(chunk)
    try:
        parsed = json.loads(body)
    except (ValueError, RecursionError):
        raise HTTPException(400, "Expected a JSON object") from None
    if not isinstance(parsed, dict):
        raise HTTPException(400, "Expected a JSON object")
    return parsed


AuthJSON = Annotated[dict[str, Any], Depends(auth_json)]


def session_response(zone: Zone, tokens: SessionTokens | None = None) -> Response:
    response = Response(status_code=204)
    for kind, value, age in (
        ("access", tokens.access if tokens else "", tokens.access_age if tokens else 0),
        ("refresh", tokens.refresh if tokens else "", tokens.refresh_age if tokens else 0),
    ):
        response.set_cookie(
            cookie_name(zone, kind),
            value,
            max_age=age,
            secure=True,
            httponly=True,
            samesite="strict",
        )
    return response


@contextmanager
def credential_errors() -> Generator[None]:
    # Do not expose parser exceptions: they may contain untrusted credential fields.
    try:
        yield
    except (WebAuthnException, ValueError, TypeError, RecursionError):
        raise HTTPException(400, "Invalid passkey response") from None


async def claim_challenge(
    store: AuthStore, zone: Zone, ceremony: Ceremony, payload: dict[str, Any]
) -> bytes:
    response = payload.get("response")
    encoded = response.get("clientDataJSON") if isinstance(response, dict) else None
    if not isinstance(encoded, str):
        raise HTTPException(400, "Invalid passkey response")
    with credential_errors():
        client_data = parse_client_data_json(base64url_to_bytes(encoded))
    if not await store.consume_challenge(zone, ceremony, client_data.challenge):
        raise HTTPException(400, "Invalid or expired challenge")
    if client_data.cross_origin:
        raise HTTPException(400, "Cross-origin passkey response")
    return client_data.challenge


router = APIRouter(prefix=AUTH_PREFIX)


def auth_origin(settings: Settings, zone: Zone) -> str:
    return settings.private_origin if zone == "private" else settings.public_origin


@router.get("/session")
async def session_state(request: Request) -> dict[str, bool | Zone]:
    context = auth_context(request)
    return {"authenticated": context.authenticated, "zone": context.zone}


@router.post("/register/options", dependencies=[Depends(auth_json)])
async def register_options(request: Request, deps: Resources) -> Response:
    zone = auth_context(request).zone
    async with deps.sessions.begin() as session:
        account = await auth_account(session)
        enrolled = await session.scalars(select(AuthCredential.id))
        options = generate_registration_options(
            rp_id=deps.settings.rp_id,
            rp_name="Pocket",
            user_name=deps.settings.owner_login,
            user_id=account.user_handle.bytes,
            challenge=deps.auth_store.issue_challenge(session, zone, "register"),
            timeout=CHALLENGE_TIMEOUT_MS,
            authenticator_selection=AuthenticatorSelectionCriteria(
                resident_key=ResidentKeyRequirement.REQUIRED,
                user_verification=UserVerificationRequirement.REQUIRED,
            ),
            exclude_credentials=[
                PublicKeyCredentialDescriptor(id=credential_id) for credential_id in enrolled
            ],
        )
    return Response(options_to_json(options), media_type="application/json")


@router.post("/register/verify", status_code=204)
async def register_verify(request: Request, payload: AuthJSON, deps: Resources) -> Response:
    zone = auth_context(request).zone
    challenge = await claim_challenge(deps.auth_store, zone, "register", payload)
    with credential_errors():
        credential = parse_registration_credential_json(payload)
        verified = verify_registration_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=deps.settings.rp_id,
            expected_origin=auth_origin(deps.settings, zone),
            require_user_verification=True,
        )
        if verified.credential_id != credential.raw_id or len(verified.credential_id) > 1023:
            raise HTTPException(400, "Invalid passkey response")
    async with deps.sessions.begin() as session:
        enrolled = await session.scalar(
            insert(AuthCredential)
            .values(
                id=verified.credential_id,
                public_key=verified.credential_public_key,
                sign_count=verified.sign_count,
            )
            .on_conflict_do_nothing(index_elements=[AuthCredential.id])
            .returning(AuthCredential.id)
        )
    if enrolled is None:
        raise HTTPException(409, "Passkey already registered")
    return Response(status_code=204)


@router.post("/login/options", dependencies=[Depends(auth_json)])
async def login_options(request: Request, deps: Resources) -> Response:
    zone = auth_context(request).zone
    async with deps.sessions.begin() as session:
        options = generate_authentication_options(
            rp_id=deps.settings.rp_id,
            challenge=deps.auth_store.issue_challenge(session, zone, "login"),
            timeout=CHALLENGE_TIMEOUT_MS,
            user_verification=UserVerificationRequirement.REQUIRED,
        )
    return Response(options_to_json(options), media_type="application/json")


@router.post("/login/verify", status_code=204)
async def login_verify(request: Request, payload: AuthJSON, deps: Resources) -> Response:
    zone = auth_context(request).zone
    challenge = await claim_challenge(deps.auth_store, zone, "login", payload)
    with credential_errors():
        credential = parse_authentication_credential_json(payload)
    async with deps.sessions.begin() as session:
        account = await auth_account(session)
        if credential.response.user_handle != account.user_handle.bytes:
            raise HTTPException(401, "Invalid passkey")
        enrolled = await session.get(AuthCredential, credential.raw_id, with_for_update=True)
        if enrolled is None:
            raise HTTPException(401, "Invalid passkey")
        with credential_errors():
            verified = verify_authentication_response(
                credential=credential,
                expected_challenge=challenge,
                expected_rp_id=deps.settings.rp_id,
                expected_origin=auth_origin(deps.settings, zone),
                credential_public_key=enrolled.public_key,
                credential_current_sign_count=enrolled.sign_count,
                require_user_verification=True,
            )
        enrolled.sign_count = verified.new_sign_count
        tokens = await deps.auth_store.new_session(session, zone)
    return session_response(zone, tokens)


@router.post("/password", status_code=204)
async def password_login(payload: AuthJSON, deps: Resources) -> Response:
    candidate = payload.get("password")
    password = password_bytes(candidate) if isinstance(candidate, str) else None
    if password is None:
        raise HTTPException(401, "Invalid password")
    async with deps.sessions() as session:
        digest = (await auth_account(session)).password_hash
    if digest is None or not await run_in_threadpool(verify_password, digest, password):
        raise HTTPException(401, "Invalid password")
    async with deps.sessions.begin() as session:
        tokens = await deps.auth_store.new_session(session, "private")
    return session_response("private", tokens)


@router.post("/refresh", status_code=204, dependencies=[Depends(auth_json)])
async def refresh(request: Request, deps: Resources) -> Response:
    zone = auth_context(request).zone
    tokens = await deps.auth_store.refresh(zone, request.cookies.get(cookie_name(zone, "refresh")))
    if tokens is None:
        raise HTTPException(401, "Session is not refreshable")
    return session_response(zone, tokens)


@router.post("/logout", status_code=204, dependencies=[Depends(auth_json)])
async def logout(request: Request, deps: Resources) -> Response:
    zone = auth_context(request).zone
    await deps.auth_store.logout(
        zone,
        request.cookies.get(cookie_name(zone, "access")),
        request.cookies.get(cookie_name(zone, "refresh")),
    )
    return session_response(zone)
