from uuid import UUID

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel
from sqlalchemy import select

from pocket.api.auth import single_header
from pocket.api.dependencies import Resources
from pocket.domain.alerts import (
    CHANNELS,
    ChannelState,
    IncidentView,
    TestResult,
)
from pocket.store.incidents import incident_views
from pocket.store.models import Delivery
from pocket.store.notifications import channel_states, enqueue


class AlertsOverview(BaseModel):
    incidents: list[IncidentView]
    channels: list[ChannelState]


class TestRequest(BaseModel):
    event_id: UUID


router = APIRouter(prefix="/api/alerts")


@router.get("")
async def overview(deps: Resources) -> AlertsOverview:
    async with deps.sessions() as session:
        return AlertsOverview(
            incidents=await incident_views(session), channels=await channel_states(session)
        )


@router.post("/test", status_code=status.HTTP_202_ACCEPTED)
async def test_alert(request: Request, deps: Resources) -> TestRequest:
    # A browser on another origin cannot add this header without a CORS preflight.
    if single_header(request.scope, b"x-pocket-intent") != b"test-alert":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Missing test-alert intent")
    subject = "Pocket test alert"
    message = f"{subject}\n{deps.policy.link()}"
    async with deps.sessions.begin() as session:
        event_id = enqueue(
            session, "test", subject, ((channel, message) for channel in CHANNELS), deps.clock()
        )
    return TestRequest(event_id=event_id)


@router.get("/test/{event_id}")
async def test_results(event_id: UUID, deps: Resources) -> list[TestResult]:
    async with deps.sessions() as session:
        deliveries = await session.scalars(
            select(Delivery)
            .where(Delivery.event_id == event_id, Delivery.event == "test")
            .order_by(Delivery.channel.desc())
        )
        results = [
            TestResult(channel=row.channel, sent_at=row.sent_at, last_error=row.last_error)
            for row in deliveries
        ]
    if not results:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Test alert not found")
    return results
