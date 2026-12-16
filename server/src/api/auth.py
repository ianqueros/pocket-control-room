import json
from collections.abc import Generator
from contextlib import contextmanager
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from starlette.concurrency import run_in_threadpool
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

from api.core.auth import auth_context, cookie_name
from shared.core.config import Settings
from shared.core.database.auth import CHALLENGE_TTL, AuthStore, SessionTokens, auth_account
from shared.core.database.auth_models import AuthCredential, Ceremony, Zone
from shared.core.password import password_bytes, verify_password

MAX_BODY_BYTES = 32 * 1024
CHALLENGE_TIMEOUT_MS = int(CHALLENGE_TTL.total_seconds() * 1000)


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


def auth_router(store: AuthStore, settings: Settings) -> APIRouter:
    router = APIRouter(prefix="/api/auth")
    rp_id = settings.rp_id
    origins = {"public": settings.public_origin, "private": settings.private_origin}

    @router.get("/session")
    async def session_state(request: Request) -> dict[str, bool | Zone]:
        context = auth_context(request)
        return {"authenticated": context.authenticated, "zone": context.zone}

    @router.post("/register/options", dependencies=[Depends(auth_json)])
    async def register_options(request: Request) -> Response:
        zone = auth_context(request).zone
        async with store.sessions.begin() as session:
            account = await auth_account(session)
            enrolled = await session.scalars(select(AuthCredential.id))
            options = generate_registration_options(
                rp_id=rp_id,
                rp_name="Pocket",
                user_name=settings.owner_login,
                user_id=account.user_handle.bytes,
                challenge=store.issue_challenge(session, zone, "register"),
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
    async def register_verify(request: Request, payload: AuthJSON) -> Response:
        zone = auth_context(request).zone
        challenge = await claim_challenge(store, zone, "register", payload)
        with credential_errors():
            credential = parse_registration_credential_json(payload)
            verified = verify_registration_response(
                credential=credential,
                expected_challenge=challenge,
                expected_rp_id=rp_id,
                expected_origin=origins[zone],
                require_user_verification=True,
            )
            if verified.credential_id != credential.raw_id or len(verified.credential_id) > 1023:
                raise HTTPException(400, "Invalid passkey response")
        async with store.sessions.begin() as session:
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
    async def login_options(request: Request) -> Response:
        zone = auth_context(request).zone
        async with store.sessions.begin() as session:
            options = generate_authentication_options(
                rp_id=rp_id,
                challenge=store.issue_challenge(session, zone, "login"),
                timeout=CHALLENGE_TIMEOUT_MS,
                user_verification=UserVerificationRequirement.REQUIRED,
            )
        return Response(options_to_json(options), media_type="application/json")

    @router.post("/login/verify", status_code=204)
    async def login_verify(request: Request, payload: AuthJSON) -> Response:
        zone = auth_context(request).zone
        challenge = await claim_challenge(store, zone, "login", payload)
        with credential_errors():
            credential = parse_authentication_credential_json(payload)
        async with store.sessions.begin() as session:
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
                    expected_rp_id=rp_id,
                    expected_origin=origins[zone],
                    credential_public_key=enrolled.public_key,
                    credential_current_sign_count=enrolled.sign_count,
                    require_user_verification=True,
                )
            enrolled.sign_count = verified.new_sign_count
            tokens = await store.new_session(session, zone)
        return session_response(zone, tokens)

    @router.post("/password", status_code=204)
    async def password_login(payload: AuthJSON) -> Response:
        candidate = payload.get("password")
        password = password_bytes(candidate) if isinstance(candidate, str) else None
        if password is None:
            raise HTTPException(401, "Invalid password")
        async with store.sessions() as session:
            digest = (await auth_account(session)).password_hash
        if digest is None or not await run_in_threadpool(verify_password, digest, password):
            raise HTTPException(401, "Invalid password")
        async with store.sessions.begin() as session:
            tokens = await store.new_session(session, "private")
        return session_response("private", tokens)

    @router.post("/refresh", status_code=204, dependencies=[Depends(auth_json)])
    async def refresh(request: Request) -> Response:
        zone = auth_context(request).zone
        tokens = await store.refresh(zone, request.cookies.get(cookie_name(zone, "refresh")))
        if tokens is None:
            raise HTTPException(401, "Session is not refreshable")
        return session_response(zone, tokens)

    @router.post("/logout", status_code=204, dependencies=[Depends(auth_json)])
    async def logout(request: Request) -> Response:
        zone = auth_context(request).zone
        await store.logout(
            zone,
            request.cookies.get(cookie_name(zone, "access")),
            request.cookies.get(cookie_name(zone, "refresh")),
        )
        return session_response(zone)

    return router
