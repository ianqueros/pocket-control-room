import re
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import Field, HttpUrl, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict
from sqlalchemy.engine import URL


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="POCKET_", hide_input_in_errors=True)

    owner_login: str = Field(min_length=1, pattern=r"^[^\s,]+$")
    worker_token: SecretStr = Field(min_length=1)
    public_origin: str = "https://pocket.example.com"
    private_origin: str = "https://pocket.example.com:8443"
    checks_file: Path = Path("/app/checks.json")
    alerts_file: Path = Path("/app/alerts.json")
    alert_secrets_dir: Path = Path("/run/pocket-alerts")
    gateway_proof_file: Path = Path("/run/pocket-gateway-proof")
    report_token_hashes_file: Path = Path("/run/pocket-report-token-hashes.json")
    drift_manifest_url: HttpUrl | None = None
    drift_manifest_poll_seconds: float = Field(default=30, ge=0.05)
    telegram_base_url: HttpUrl = HttpUrl("https://api.telegram.org")
    resend_base_url: HttpUrl = HttpUrl("https://api.resend.com")
    db_host: str = Field(min_length=1)
    db_port: int = Field(default=5432, ge=1, le=65535)
    db_name: str = Field(min_length=1)
    db_user: str = Field(min_length=1)
    db_password: SecretStr = Field(min_length=1)

    @field_validator("public_origin", "private_origin")
    @classmethod
    def validate_origin(cls, value: str) -> str:
        url = urlsplit(value)
        host = url.hostname
        port = url.port
        if (
            host is None
            or not host.isascii()
            or url.scheme not in {"https", "http"}
            or (url.scheme == "http" and host != "localhost")
            or port == {"https": 443, "http": 80}[url.scheme]
            or value != f"{url.scheme}://{host}" + (f":{port}" if port is not None else "")
        ):
            raise ValueError("Expected an exact HTTPS origin or HTTP localhost origin")
        return value

    @model_validator(mode="after")
    def validate_origin_pair(self) -> "Settings":
        if (
            self.public_origin == self.private_origin
            or urlsplit(self.public_origin).hostname != urlsplit(self.private_origin).hostname
        ):
            raise ValueError("Public and private origins must be distinct and share a hostname")
        return self

    @property
    def rp_id(self) -> str:
        host = urlsplit(self.public_origin).hostname
        assert host is not None  # Validated above.
        return host

    def read_gateway_proof(self) -> bytes:
        proof = self.gateway_proof_file.read_bytes().removesuffix(b"\n")
        if not re.fullmatch(rb"[0-9a-f]{64}", proof):
            raise ValueError("The gateway proof file must contain a 64-digit lowercase hex token")
        return proof

    @property
    def database_url(self) -> URL:
        return URL.create(
            "postgresql+asyncpg",
            username=self.db_user,
            password=self.db_password.get_secret_value(),
            host=self.db_host,
            port=self.db_port,
            database=self.db_name,
        )
