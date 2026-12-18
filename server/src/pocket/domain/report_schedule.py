import re
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


@dataclass(frozen=True, slots=True)
class CalendarSchedule:
    zone: ZoneInfo
    times: tuple[time, ...]
    weekday: int | None

    def next_slot(self, anchor: datetime, *, inclusive: bool) -> datetime:
        day = anchor.astimezone(self.zone).date()
        while True:
            if self.weekday is None or day.weekday() == self.weekday:
                for slot in self.times:
                    local = datetime.combine(day, slot, self.zone)
                    candidate = local.astimezone(UTC)
                    if candidate < anchor or (candidate == anchor and not inclusive):
                        continue
                    # Skip missing wall times; run once at the first of any repeated time.
                    if candidate.astimezone(self.zone) == local:
                        return candidate
            day += timedelta(days=1)


@lru_cache(maxsize=128)
def parse_schedule(value: str) -> CalendarSchedule | timedelta:
    interval = re.fullmatch(r"every ([1-9][0-9]{0,7})s", value)
    if interval and (seconds := int(interval[1])) <= 31_536_000:
        return timedelta(seconds=seconds)

    match value.split(" "):
        case ["daily", times, zone]:
            weekday = None
        case ["weekly", day, times, zone] if day in WEEKDAYS and "," not in times:
            weekday = WEEKDAYS.index(day)
        case _:
            raise ValueError("expected a daily, weekly, or interval report schedule")
    slots = times.split(",")
    if len(set(slots)) != len(slots) or any(
        not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", slot) for slot in slots
    ):
        raise ValueError("report schedules require unique HH:MM times")
    try:
        timezone = ZoneInfo(zone)
    except (ZoneInfoNotFoundError, ValueError) as error:
        raise ValueError("report schedules require an IANA time zone") from error
    wall_times = tuple(time.fromisoformat(slot) for slot in sorted(slots))
    return CalendarSchedule(timezone, wall_times, weekday)
