from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

MIN_PASSWORD_LENGTH = 12
MAX_PASSWORD_LENGTH = 1024
password_hasher = PasswordHasher()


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
