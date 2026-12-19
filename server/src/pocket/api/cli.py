import argparse
import asyncio
import sys
import time
import warnings
from getpass import GetPassWarning, getpass
from uuid import UUID
from zoneinfo import ZoneInfoNotFoundError

import httpx
from pydantic import TypeAdapter, ValidationError
from sqlalchemy.ext.asyncio import async_sessionmaker

from pocket.api.auth import GATEWAY_PROOF_HEADER, load_report_token_hashes
from pocket.config import Settings
from pocket.domain.alerts import AlertSettings, TestResult
from pocket.domain.auth import (
    MAX_PASSWORD_LENGTH,
    MIN_PASSWORD_LENGTH,
    password_bytes,
    password_hasher,
)
from pocket.domain.checks import ReportCheckDefinition, load_definitions, now_utc
from pocket.domain.delivery import read_secret
from pocket.store.auth import AuthStore, auth_account
from pocket.store.session import DATABASE_ERRORS, create_engine


def validate_config() -> int:
    try:
        settings = Settings()
        settings.read_gateway_proof()
    except (OSError, ValueError):
        print("Pocket settings or gateway proof are invalid.", file=sys.stderr)
        return 1
    try:
        AlertSettings.load(settings.alerts_file)
        for name in ("telegram_bot_token", "telegram_chat_id", "resend_api_key"):
            read_secret(settings.alert_secrets_dir, name)
    except (OSError, ValueError, ZoneInfoNotFoundError):
        print("Pocket alert policy or delivery credentials are invalid.", file=sys.stderr)
        return 1
    try:
        definitions = load_definitions(settings.checks_file)
    except (OSError, ValueError):
        print("Pocket check catalog is invalid.", file=sys.stderr)
        return 1
    try:
        report_hosts = load_report_token_hashes(settings.report_token_hashes_file)
        if not report_hosts or any(
            check.report_host not in report_hosts
            for check in definitions
            if isinstance(check, ReportCheckDefinition)
        ):
            raise ValueError
    except (OSError, ValueError):
        print("Pocket report token policy is invalid or lacks a configured host.", file=sys.stderr)
        return 1
    return 0


def test_alert() -> int:
    results: list[TestResult] = []
    adapter = TypeAdapter(list[TestResult])
    try:
        settings = Settings()
        proof = settings.read_gateway_proof()
        with httpx.Client(
            base_url="http://127.0.0.1:8080",
            headers={
                "Tailscale-User-Login": settings.owner_login,
                "X-Pocket-Zone": "private",
                GATEWAY_PROOF_HEADER.decode(): proof.decode("ascii"),
            },
            trust_env=False,
        ) as client:
            accepted = client.post("/api/alerts/test", headers={"X-Pocket-Intent": "test-alert"})
            accepted.raise_for_status()
            event_id = accepted.json()["event_id"]
            deadline = time.monotonic() + 25
            while True:
                response = client.get(f"/api/alerts/test/{event_id}")
                response.raise_for_status()
                results = adapter.validate_json(response.content)
                if (
                    all(item.sent_at or item.last_error for item in results)
                    or time.monotonic() >= deadline
                ):
                    break
                time.sleep(0.25)
    except (httpx.HTTPError, OSError, ValueError):
        print("Could not get test-alert results from Pocket. A queued test may still be sent.")
        return 1

    for item in results:
        outcome = (
            "sent"
            if item.sent_at
            else (f"failed; queued for retry ({item.last_error})" if item.last_error else "queued")
        )
        name = "Telegram" if item.channel == "telegram" else "Email"
        print(f"{name}: {outcome}")
    return 0 if all(item.sent_at for item in results) else 1


def read_password(stdin: bool) -> bytes | None:
    try:
        if stdin or not sys.stdin.isatty():
            value = sys.stdin.read(MAX_PASSWORD_LENGTH + 2).removesuffix("\n")
        else:
            # Abort rather than allowing getpass to fall back to visible terminal input.
            with warnings.catch_warnings():
                warnings.simplefilter("error", GetPassWarning)
                value = getpass("New fallback password: ")
                if value != getpass("Confirm fallback password: "):
                    print("Passwords do not match.", file=sys.stderr)
                    return None
    except (EOFError, GetPassWarning, UnicodeError):
        print("Could not read password securely.", file=sys.stderr)
        return None
    password = password_bytes(value)
    if password is None:
        print(
            f"Password must be {MIN_PASSWORD_LENGTH}–{MAX_PASSWORD_LENGTH} characters of UTF-8.",
            file=sys.stderr,
        )
    return password


async def manage_auth(args: argparse.Namespace, password_hash: str | None = None) -> int:
    try:
        engine = create_engine(Settings())
    except ValidationError:
        print("Pocket configuration is invalid.", file=sys.stderr)
        return 1
    store = AuthStore(async_sessionmaker(engine, expire_on_commit=False), now_utc)
    try:
        if password_hash is not None:
            async with store.sessions.begin() as session:
                (await auth_account(session)).password_hash = password_hash
            print("Fallback password set.")
        elif args.session_command == "list":
            print("ID\tZONE\tCREATED_AT\tEXPIRES_AT")
            for item in await store.list_sessions():
                print(
                    f"{item.id}\t{item.zone}\t{item.created_at.isoformat()}\t"
                    f"{item.expires_at.isoformat()}"
                )
        else:
            count = await store.revoke_sessions(args.session_id)
            if not args.all and not count:
                print("Active session not found.", file=sys.stderr)
                return 1
            print(f"Revoked {count} session(s).")
    except DATABASE_ERRORS:
        print("Could not update or read Pocket authentication state.", file=sys.stderr)
        return 1
    finally:
        await engine.dispose()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="pocket")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("test-alert")
    commands.add_parser(
        "validate-config", help="Check deployment files without opening the database"
    )
    session = commands.add_parser("session").add_subparsers(dest="session_command", required=True)
    session.add_parser("list", help="List active sessions")
    revoke = session.add_parser("revoke", help="Revoke one active session or all active sessions")
    target = revoke.add_mutually_exclusive_group(required=True)
    target.add_argument("session_id", metavar="UUID", type=UUID, nargs="?")
    target.add_argument("--all", action="store_true")
    password = commands.add_parser("password").add_subparsers(required=True)
    password.add_parser("set").add_argument("--stdin", action="store_true", help="Read from stdin")
    args, extra = parser.parse_known_args()
    if extra:
        parser.error("unexpected arguments")
    if args.command == "test-alert":
        return test_alert()
    if args.command == "validate-config":
        return validate_config()
    if args.command == "password":
        new_password = read_password(args.stdin)
        if new_password is None:
            return 1
        return asyncio.run(manage_auth(args, password_hasher.hash(new_password)))
    return asyncio.run(manage_auth(args))


if __name__ == "__main__":
    raise SystemExit(main())
