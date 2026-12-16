import json
import re
from collections import deque
from dataclasses import dataclass
from hashlib import sha256
from hmac import compare_digest
from math import ceil
from pathlib import Path
from time import monotonic
from typing import cast

from starlette.datastructures import MutableHeaders
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from shared.core.config import Settings
from shared.core.database.auth import AuthStore
from shared.core.database.auth_models import Zone

HEX_TOKEN = re.compile(rb"[0-9a-f]{64}")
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
        login = single_header(scope, b"tailscale-user-login")
        return login is not None and compare_digest(login, self.owner_login)

    def is_worker(self, scope: Scope) -> bool:
        authorization = single_header(scope, b"authorization")
        if authorization is None:
            return False
        scheme, _, credentials = authorization.partition(b" ")
        return scheme.lower() == b"bearer" and compare_digest(credentials, self.worker_token)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def no_cache(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "no-store"
            await send(message)

        path, method = scope["path"], scope["method"]
        zone = ZONES.get(single_header(scope, b"x-pocket-zone") or b"")

        async def reject(code: int, detail: str, headers: dict[str, str] | None = None) -> None:
            await JSONResponse({"detail": detail}, status_code=code, headers=headers)(
                scope, receive, no_cache
            )

        if zone == "public" and any(
            under(path, prefix)
            for prefix in (REGISTRATION, f"{AUTH_PREFIX}/password", "/api/reports", "/internal")
        ):
            await reject(404, "Not found")
            return

        # Workers call the backend directly and have their own bearer authentication.
        if path.startswith("/internal/worker/"):
            if self.is_worker(scope):
                await self.app(scope, receive, no_cache)
            else:
                await reject(401, "Unauthorized", {"WWW-Authenticate": "Bearer"})
            return

        if zone is None:
            await reject(403, "Missing or invalid zone")
            return

        # The report handler authenticates the reporter and checks its per-check host scope.
        if method == "POST" and REPORT_POST.fullmatch(path):
            await self.app(scope, receive, no_cache)
            return

        if under(path, AUTH_PREFIX):
            registration = under(path, REGISTRATION)
            if method == "POST" and single_header(scope, b"origin") != self.origins[zone]:
                await reject(403, "Invalid origin")
                return
            authenticated = False
            if path == f"{AUTH_PREFIX}/session" or registration:
                authenticated = await self.authenticated(scope, zone)
                if registration and not authenticated:
                    await reject(403, "Forbidden")
                    return
            if method == "POST" and (delay := self.retry_after(zone, path)):
                await reject(429, "Too many authentication requests", {"Retry-After": str(delay)})
                return
            scope.setdefault("state", {})["pocket_auth"] = AuthContext(zone, authenticated)
        elif not await self.authenticated(scope, zone):
            await reject(401 if zone == "public" else 403, "Authentication required")
            return

        await self.app(scope, receive, no_cache)
