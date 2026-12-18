import re
from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
from typing import Literal

from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

Zone = Literal["public", "private"]
Ceremony = Literal["register", "login"]
CHALLENGE_TTL = timedelta(minutes=2)
ACCESS_TTL = timedelta(minutes=15)
SESSION_TTL = timedelta(days=7)
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")
MIN_PASSWORD_LENGTH = 12
MAX_PASSWORD_LENGTH = 1024
password_hasher = PasswordHasher()


@dataclass(frozen=True)
class SessionTokens:
    access: str
    refresh: str
    access_age: int
    refresh_age: int


def token_digest(token: str | None) -> bytes | None:
    if token is None or TOKEN.fullmatch(token) is None:
        return None
    return sha256(token.encode("ascii")).digest()


def password_bytes(password: str) -> bytes | None:
    if not MIN_PASSWORD_LENGTH <= len(password) <= MAX_PASSWORD_LENGTH:
        return None
    try:
        return password.encode()
    except UnicodeEncodeError:
        return None


def verify_password(digest: str, password: bytes) -> bool:
    try:
        return password_hasher.verify(digest, password)
    except VerifyMismatchError:
        return False
