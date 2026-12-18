import asyncio
import logging
from pathlib import Path
from urllib.parse import quote
from uuid import UUID

import httpx

from pocket.config import Settings
from pocket.domain.alerts import AlertSettings, Channel


def read_secret(directory: Path, name: str) -> str:
    value = (directory / name).read_text().rstrip("\r\n")
    if not value or any(
        char.isspace() or not char.isascii() or not char.isprintable() for char in value
    ):
        raise ValueError(f"{name} must be a nonempty single-line credential")
    return value


class AlertTransport:
    def __init__(
        self, settings: Settings, policy: AlertSettings, client: httpx.AsyncClient
    ) -> None:
        directory = settings.alert_secrets_dir
        token = quote(read_secret(directory, "telegram_bot_token"), safe=":")
        self.telegram_url = f"{str(settings.telegram_base_url).rstrip('/')}/bot{token}/sendMessage"
        self.chat_id = read_secret(directory, "telegram_chat_id")
        self.resend_url = f"{str(settings.resend_base_url).rstrip('/')}/emails"
        self.resend_key = read_secret(directory, "resend_api_key")
        self.policy = policy
        self.client = client
        # Telegram embeds the secret in the URL. Never log HTTP requests or exception details.
        logging.getLogger("httpx").setLevel(logging.WARNING)
        logging.getLogger("httpcore").setLevel(logging.WARNING)

    async def send(
        self, channel: Channel, event_id: UUID, *, subject: str, message: str
    ) -> str | None:
        try:
            async with asyncio.timeout(8):
                if channel == "telegram":
                    response = await self.client.post(
                        self.telegram_url,
                        json={
                            "chat_id": self.chat_id,
                            "text": message,
                            "link_preview_options": {"is_disabled": True},
                        },
                    )
                else:
                    response = await self.client.post(
                        self.resend_url,
                        headers={
                            "Authorization": f"Bearer {self.resend_key}",
                            "Idempotency-Key": f"pocket/{event_id}",
                        },
                        json={
                            "from": self.policy.email_from,
                            "to": [self.policy.email_to],
                            "subject": subject,
                            "text": message,
                        },
                    )
        except (httpx.TimeoutException, TimeoutError):
            return "Provider timed out"
        except httpx.RequestError:
            return "Could not reach provider"

        if not response.is_success:
            return f"Provider returned HTTP {response.status_code}"
        try:
            body = response.json()
        except ValueError:
            return "Provider returned invalid JSON"
        if isinstance(body, dict):
            if channel == "telegram" and body.get("ok") is True:
                return None
            if channel == "email" and isinstance(body.get("id"), str) and body["id"]:
                return None
        return "Provider did not confirm delivery"
