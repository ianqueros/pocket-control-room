import httpx
from testcontainers.community.postgres import PostgresContainer

OWNER_HEADER = "Tailscale-User-Login"


async def test_only_one_exact_owner_can_access_any_path(
    http_client: httpx.AsyncClient, owner_login: str
) -> None:
    for headers in (
        [],
        [(OWNER_HEADER, owner_login.upper())],
        [(OWNER_HEADER, owner_login), (OWNER_HEADER.lower(), owner_login)],
        [(OWNER_HEADER, owner_login), (OWNER_HEADER, "other@example.test")],
        [(OWNER_HEADER, "other@example.test"), (OWNER_HEADER, owner_login)],
        [(OWNER_HEADER, f"{owner_login}, {owner_login}")],
    ):
        for path in ("/", "/api/health", "/openapi.json", "/unknown"):
            response = await http_client.get(path, headers=headers)
            assert response.status_code == 403
            assert response.headers["cache-control"] == "no-store"

    response = await http_client.get("/unknown", headers={OWNER_HEADER: owner_login})
    assert response.status_code == 404
    assert response.headers["cache-control"] == "no-store"


async def test_health_recovers_after_postgres_stops_responding(
    http_client: httpx.AsyncClient, postgres: PostgresContainer, owner_login: str
) -> None:
    headers = {OWNER_HEADER: owner_login}
    available = {"server": "available", "database": "available"}
    before = await http_client.get("/api/health", headers=headers)
    assert before.status_code == 200
    assert before.headers["cache-control"] == "no-store"
    assert before.json() == available

    container = postgres.get_wrapped_container()
    container.pause()
    try:
        during = await http_client.get("/api/health", headers=headers)
        assert during.status_code == 503
        assert during.headers["cache-control"] == "no-store"
        assert during.json() == {"server": "available", "database": "unavailable"}
    finally:
        container.unpause()

    after = await http_client.get("/api/health", headers=headers)
    assert after.status_code == 200
    assert after.headers["cache-control"] == "no-store"
    assert after.json() == available
