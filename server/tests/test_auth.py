import asyncio
import json
import os
import sys
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from secrets import token_bytes, token_urlsafe
from typing import Any
from uuid import UUID

import httpx
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import delete, select, update
from webauthn.helpers import bytes_to_base64url, encode_cbor

from shared.core.checks import now_utc
from shared.core.config import Settings
from shared.core.database.auth_models import (
    AuthAccount,
    AuthChallenge,
    AuthCredential,
    AuthRefresh,
    AuthSession,
)
from shared.core.database.session import create_engine
from tests.conftest import running_http_server

ORIGINS = {"private": "https://localhost:18476", "public": "https://localhost:18477"}
OWNER = "Tailscale-User-Login"
ZONE = "X-Pocket-Zone"


@dataclass
class AuthClock:
    now: datetime = field(default_factory=now_utc)

    def __call__(self) -> datetime:
        return self.now


@pytest.fixture
async def auth_clock(
    isolated_schedule: None,
    checks_file: Path,
    fake_providers: None,
    monkeypatch: pytest.MonkeyPatch,
) -> AsyncIterator[AuthClock]:
    for zone, origin in ORIGINS.items():
        monkeypatch.setenv(f"POCKET_{zone.upper()}_ORIGIN", origin)
    engine = create_engine(Settings())

    async def clear() -> None:
        async with engine.begin() as connection:
            for table in (AuthChallenge, AuthCredential, AuthSession):
                await connection.execute(delete(table))
            await connection.execute(update(AuthAccount).values(password_hash=None))

    try:
        await clear()
        try:
            yield AuthClock()
        finally:
            await clear()
    finally:
        await engine.dispose()


async def post(
    client: httpx.AsyncClient,
    path: str,
    zone: str,
    body: dict[str, Any] | None = None,
    /,
    **headers: str,
) -> httpx.Response:
    return await client.post(
        f"/api/auth/{path}",
        json={} if body is None else body,
        headers={ZONE: zone, "Origin": ORIGINS[zone], **headers},
    )


async def is_authenticated(client: httpx.AsyncClient, zone: str, **headers: str) -> bool:
    response = await client.get("/api/auth/session", headers={ZONE: zone, **headers})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() in (
        {"zone": zone, "authenticated": True},
        {"zone": zone, "authenticated": False},
    )
    return response.json()["authenticated"] is True


def cookie_header(response: httpx.Response, kind: str | None = None) -> str:
    return "; ".join(
        f"{name}={value}"
        for name, value in response.cookies.items()
        if kind is None or name.endswith(f"-{kind}")
    )


@dataclass
class Passkey:
    # Exercise WebAuthn verification with a discoverable, backed-up ES256 credential.
    id: bytes = field(default_factory=lambda: token_bytes(32))
    key: ec.EllipticCurvePrivateKey = field(
        default_factory=lambda: ec.generate_private_key(ec.SECP256R1())
    )
    user_handle: str = ""

    def credential(self, client_data: bytes, **response: str) -> dict[str, Any]:
        credential_id = bytes_to_base64url(self.id)
        return {
            "id": credential_id,
            "rawId": credential_id,
            "type": "public-key",
            "response": {"clientDataJSON": bytes_to_base64url(client_data), **response},
        }

    def registration(
        self, options: dict[str, Any], *, uv: bool = True, origin: str = ORIGINS["private"]
    ) -> dict[str, Any]:
        self.user_handle = options["user"]["id"]
        pub = self.key.public_key().public_numbers()
        cose_key = encode_cbor({1: 2, 3: -7, -1: 1, -2: pub.x.to_bytes(32), -3: pub.y.to_bytes(32)})
        auth_data = (
            authenticator_data(options["rp"]["id"], uv, 0, extra_flags=0x40)
            + bytes(16)
            + len(self.id).to_bytes(2)
            + self.id
            + cose_key
        )
        return self.credential(
            client_data("create", options["challenge"], origin),
            attestationObject=bytes_to_base64url(
                encode_cbor({"fmt": "none", "attStmt": {}, "authData": auth_data})
            ),
        )

    def assertion(
        self,
        options: dict[str, Any],
        *,
        origin: str = ORIGINS["public"],
        rp_id: str | None = None,
        uv: bool = True,
        count: int = 0,
    ) -> dict[str, Any]:
        data = client_data("get", options["challenge"], origin)
        auth_data = authenticator_data(rp_id or options["rpId"], uv, count)
        signature = self.key.sign(auth_data + sha256(data).digest(), ec.ECDSA(hashes.SHA256()))
        return self.credential(
            data,
            authenticatorData=bytes_to_base64url(auth_data),
            signature=bytes_to_base64url(signature),
            userHandle=self.user_handle,
        )


def authenticator_data(rp_id: str, uv: bool, count: int, *, extra_flags: int = 0) -> bytes:
    flags = 0x19 | (0x04 if uv else 0) | extra_flags
    return sha256(rp_id.encode()).digest() + bytes([flags]) + count.to_bytes(4)


def client_data(action: str, challenge: str, origin: str) -> bytes:
    return json.dumps(
        {"type": f"webauthn.{action}", "challenge": challenge, "origin": origin}
    ).encode()


async def enroll(client: httpx.AsyncClient, **headers: str) -> Passkey:
    options = await post(client, "register/options", "private", **headers)
    assert options.status_code == 200
    passkey = Passkey()
    verify = await post(
        client, "register/verify", "private", passkey.registration(options.json()), **headers
    )
    assert verify.status_code == 204
    return passkey


async def login(client: httpx.AsyncClient, passkey: Passkey) -> httpx.Response:
    options = await post(client, "login/options", "public")
    assert options.status_code == 200
    verified = await post(client, "login/verify", "public", passkey.assertion(options.json()))
    assert verified.status_code == 204
    return verified


async def test_auth_zone_and_exact_post_origin(auth_clock: AuthClock, owner_login: str) -> None:
    async with running_http_server(clock=auth_clock) as client:
        owner = {OWNER: owner_login}
        assert await is_authenticated(client, "private", **owner)
        assert not await is_authenticated(client, "public", **owner)
        assert not await is_authenticated(client, "private")
        assert (
            await client.get("/api/health", headers={ZONE: "public", **owner})
        ).status_code == 401
        no_zone = client.build_request("GET", "/api/auth/session", headers=owner)
        del no_zone.headers[ZONE]
        assert (await client.send(no_zone)).status_code == 403
        duplicate = [(ZONE, "private"), (ZONE, "public"), (OWNER, owner_login)]
        assert (await client.get("/api/auth/session", headers=duplicate)).status_code == 403
        for path in (
            "register/options",
            "register/verify",
            "login/options",
            "login/verify",
            "password",
            "refresh",
            "logout",
        ):
            for origin in (None, ORIGINS["public"], ORIGINS["private"] + "/"):
                headers = owner | ({"Origin": origin} if origin else {})
                response = await client.post(f"/api/auth/{path}", json={}, headers=headers)
                assert response.status_code == 403
        for path in ("login/options", "login/verify", "refresh", "logout"):
            response = await post(client, path, "public", Origin=ORIGINS["private"])
            assert response.status_code == 403
        duplicate_origin = [("Origin", ORIGINS["public"])] * 2 + [(ZONE, "public")]
        assert (
            await client.post("/api/auth/login/options", json={}, headers=duplicate_origin)
        ).status_code == 403
        valid_origin = {ZONE: "public", "Origin": ORIGINS["public"]}
        no_json = await client.post("/api/auth/login/options", content="{}", headers=valid_origin)
        assert no_json.status_code == 415
        oversized = await client.post(
            "/api/auth/login/options", json={"data": "a" * 32768}, headers=valid_origin
        )
        assert oversized.status_code == 413
        assert (await post(client, "register/options", "private")).status_code == 403
        wrong_owner = {OWNER: "other@example.test"}
        assert (await post(client, "register/verify", "private", **wrong_owner)).status_code == 403


async def test_passkeys_are_verified_and_challenges_single_use(
    auth_clock: AuthClock, owner_login: str
) -> None:
    async with running_http_server(clock=auth_clock) as client:
        owner = {OWNER: owner_login}
        passkey = Passkey()
        options = (await post(client, "register/options", "private", **owner)).json()
        assert options["rp"]["id"] == "localhost"
        assert options["attestation"] == "none"
        assert options["authenticatorSelection"]["userVerification"] == "required"
        without_uv = passkey.registration(options, uv=False)
        assert (
            await post(client, "register/verify", "private", without_uv, **owner)
        ).status_code == 400
        valid = passkey.registration(options)
        replay = await post(client, "register/verify", "private", valid, **owner)
        assert replay.status_code == 400

        options = (await post(client, "register/options", "private", **owner)).json()
        valid = passkey.registration(options)
        assert (await post(client, "login/verify", "private", valid)).status_code == 400
        assert (await post(client, "register/verify", "private", valid)).status_code == 403
        assert (await post(client, "register/verify", "private", valid, **owner)).status_code == 204
        assert (await post(client, "register/verify", "private", valid, **owner)).status_code == 400

        options = (await post(client, "login/options", "public")).json()
        assert options["rpId"] == "localhost"
        assert options["userVerification"] == "required"
        assert not options.get("allowCredentials")
        wrong_zone = passkey.assertion(options, origin=ORIGINS["private"])
        assert (await post(client, "login/verify", "private", wrong_zone)).status_code == 400
        assert (
            await post(client, "login/verify", "public", passkey.assertion(options))
        ).status_code == 204
        assert (
            await post(client, "login/verify", "public", passkey.assertion(options))
        ).status_code == 400

        for invalid in ("origin", "rp_id", "uv", "signature", "user_handle", "expired"):
            options = (await post(client, "login/options", "public")).json()
            payload = passkey.assertion(
                options,
                origin=ORIGINS["private"] if invalid == "origin" else ORIGINS["public"],
                rp_id="wrong.example.test" if invalid == "rp_id" else None,
                uv=invalid != "uv",
            )
            if invalid == "signature":
                payload["response"]["signature"] = bytes_to_base64url(token_bytes(64))
            elif invalid == "user_handle":
                payload["response"]["userHandle"] = bytes_to_base64url(token_bytes(16))
            elif invalid == "expired":
                auth_clock.now += timedelta(minutes=2)
            result = await post(client, "login/verify", "public", payload)
            assert result.status_code == (401 if invalid == "user_handle" else 400)


async def test_public_session_rotation_replay_and_private_routes(
    auth_clock: AuthClock, owner_login: str, worker_token: str
) -> None:
    async with running_http_server(clock=auth_clock) as client:
        passkey = await enroll(client, **{OWNER: owner_login})
        session = await login(client, passkey)
        public_cookie = cookie_header(session)
        raw_cookies = session.headers.get_list("set-cookie")
        assert len(raw_cookies) == 2
        assert set(session.cookies.keys()) == {
            "__Host-pocket-public-access",
            "__Host-pocket-public-refresh",
        }
        for value in raw_cookies:
            assert all(
                flag in value.lower()
                for flag in ("; secure", "; httponly", "; samesite=strict", "; path=/")
            )
            assert "; domain=" not in value.lower()
        engine = create_engine(Settings())
        try:
            async with engine.connect() as connection:
                access_digest, refresh_digest = (
                    await connection.execute(
                        select(AuthSession.access_digest, AuthRefresh.digest).join(
                            AuthRefresh, AuthRefresh.session_id == AuthSession.id
                        )
                    )
                ).one()
                assert (
                    access_digest
                    == sha256(session.cookies["__Host-pocket-public-access"].encode()).digest()
                )
                assert (
                    refresh_digest
                    == sha256(session.cookies["__Host-pocket-public-refresh"].encode()).digest()
                )
        finally:
            await engine.dispose()
        assert await is_authenticated(client, "public", Cookie=public_cookie)
        assert not await is_authenticated(client, "private", Cookie=public_cookie)
        relabeled = public_cookie.replace("pocket-public-", "pocket-private-")
        assert not await is_authenticated(client, "private", Cookie=relabeled)
        assert (await post(client, "refresh", "private", Cookie=relabeled)).status_code == 401
        assert (await post(client, "logout", "private", Cookie=relabeled)).status_code == 204
        protected = await client.get(
            "/api/health", headers={ZONE: "public", "Cookie": public_cookie}
        )
        assert protected.status_code == 200
        for path in (
            "/api/auth/register/options",
            "/api/auth/register/verify",
            "/api/auth/password",
            "/api/reports/example",
            "/internal/worker/checks",
        ):
            headers = {
                ZONE: "public",
                OWNER: owner_login,
                "Authorization": f"Bearer {worker_token}",
            }
            for method in ("GET", "POST"):
                assert (await client.request(method, path, headers=headers)).status_code == 404
                assert (
                    await client.request(method, path, headers=headers | {"Cookie": public_cookie})
                ).status_code == 404

        auth_clock.now += timedelta(minutes=15)
        assert not await is_authenticated(client, "public", Cookie=public_cookie)
        renewed = await post(client, "refresh", "public", Cookie=public_cookie)
        assert renewed.status_code == 204
        rotated = cookie_header(renewed)
        assert rotated != public_cookie
        assert not await is_authenticated(client, "public", Cookie=public_cookie)
        assert await is_authenticated(client, "public", Cookie=rotated)
        assert (await post(client, "refresh", "public", Cookie=public_cookie)).status_code == 401
        assert not await is_authenticated(client, "public", Cookie=rotated)
        assert (await post(client, "refresh", "public", Cookie=rotated)).status_code == 401

        racing = cookie_header(await login(client, passkey))
        attempts = await asyncio.gather(
            *(post(client, "refresh", "public", Cookie=racing) for _ in range(2))
        )
        assert sorted(response.status_code for response in attempts) == [204, 401]
        winner = next(response for response in attempts if response.is_success)
        assert not await is_authenticated(client, "public", Cookie=cookie_header(winner))


async def test_absolute_session_expiry_and_logout(auth_clock: AuthClock, owner_login: str) -> None:
    async with running_http_server(clock=auth_clock) as client:
        passkey = await enroll(client, **{OWNER: owner_login})
        initial = cookie_header(await login(client, passkey))
        auth_clock.now += timedelta(days=7, seconds=-10)
        renewed = await post(client, "refresh", "public", Cookie=initial)
        assert renewed.status_code == 204
        assert all("Max-Age=10;" in header for header in renewed.headers.get_list("set-cookie"))
        rotated = cookie_header(renewed)
        assert await is_authenticated(client, "public", Cookie=rotated)
        auth_clock.now += timedelta(seconds=10)
        assert not await is_authenticated(client, "public", Cookie=rotated)
        assert (await post(client, "refresh", "public", Cookie=rotated)).status_code == 401

        session = await login(client, passkey)
        # Logout must still work after the access cookie expires.
        auth_clock.now += timedelta(minutes=15)
        logout = await post(client, "logout", "public", Cookie=cookie_header(session, "refresh"))
        assert logout.status_code == 204
        assert len(logout.headers.get_list("set-cookie")) == 2
        assert all("Max-Age=0;" in header for header in logout.headers.get_list("set-cookie"))
        assert (
            await post(client, "refresh", "public", Cookie=cookie_header(session))
        ).status_code == 401


async def cli(*args: str, stdin: bytes | None = None) -> tuple[int | None, str, str]:
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        "api.cli",
        *args,
        env=os.environ | {"PYTHONPATH": "src"},
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await process.communicate(stdin)
    return process.returncode, stdout.decode(), stderr.decode()


async def test_private_fallback_and_cli_revocation(auth_clock: AuthClock) -> None:
    password = token_urlsafe(24)
    assert await cli("password", "set", "--stdin", stdin=(password + "\n").encode()) == (
        0,
        "Fallback password set.\n",
        "",
    )
    engine = create_engine(Settings())
    try:
        async with engine.connect() as connection:
            digest = await connection.scalar(select(AuthAccount.password_hash))
            assert digest is not None and digest.startswith("$argon2id$") and password not in digest
    finally:
        await engine.dispose()

    async with running_http_server(clock=auth_clock) as client:
        assert (
            await post(client, "password", "private", {"password": "wrong password"})
        ).status_code == 401
        private = await post(client, "password", "private", {"password": password})
        assert private.status_code == 204
        private_cookie = cookie_header(private)
        assert await is_authenticated(client, "private", Cookie=private_cookie)
        assert not await is_authenticated(client, "public", Cookie=private_cookie)
        passkey = await enroll(client, Cookie=private_cookie)
        public = await login(client, passkey)
        public_cookie = cookie_header(public)
        assert await is_authenticated(client, "public", Cookie=f"{private_cookie}; {public_cookie}")
        code, listed, errors = await cli("session", "list")
        assert (code, errors) == (0, "")
        rows = [line.split("\t") for line in listed.splitlines()[1:]]
        ids = {zone: str(UUID(session_id)) for session_id, zone, _, _ in rows}
        assert len(rows) == 2 and set(ids) == {"private", "public"}
        assert all(
            token not in listed for token in (*private.cookies.values(), *public.cookies.values())
        )

        assert await cli("session", "revoke", ids["public"]) == (0, "Revoked 1 session(s).\n", "")
        assert not await is_authenticated(client, "public", Cookie=public_cookie)
        assert await is_authenticated(client, "private", Cookie=private_cookie)
        assert await cli("session", "revoke", "--all") == (0, "Revoked 1 session(s).\n", "")
        assert not await is_authenticated(client, "private", Cookie=private_cookie)
        assert (await post(client, "refresh", "private", Cookie=private_cookie)).status_code == 401

        for _ in range(3):
            assert (
                await post(client, "password", "private", {"password": "wrong password"})
            ).status_code == 401
        limited = await post(client, "password", "private", {"password": password})
        assert limited.status_code == 429
        assert int(limited.headers["retry-after"]) > 0
