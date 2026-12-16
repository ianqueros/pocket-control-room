import json
import os
import sys
from datetime import UTC, datetime, timedelta

import httpx

# Exercise the real isolated server; worker tests cover the SSH transport.
mode = sys.argv[1] if len(sys.argv) > 1 else None
now = datetime.now(UTC)
check_id = "local-collector"
samples = [("ok", (now - timedelta(seconds=10)).isoformat())]
if mode == "policy":
    check_id = "local-policy"
    samples = (
        json.loads(sys.argv[2])
        if len(sys.argv) > 2
        else [("ok", (now - timedelta(minutes=10)).isoformat())]
    )
elif mode == "new":
    samples = [("ok", (now - timedelta(seconds=2)).isoformat()), ("ok", now.isoformat())]
elif mode == "confirm":
    # The fixture recovery delay is 2 s; the server accepts up to 30 s of clock skew.
    samples = [("ok", (now + timedelta(seconds=3)).isoformat())]
keys = ["SHA256:fixture-original"]
if mode in ("new", "confirm"):
    keys.append("SHA256:fixture-new")
with httpx.Client() as client:
    for status, ran_at in samples:
        evidence = {}
        if status == "ok":
            evidence = {
                "host": "fixture",
                "collected_at": int(datetime.fromisoformat(ran_at).timestamp()),
                "duration_ms": 17,
                "disk": {},
                "memory": {},
                "load": {},
                "ssh": {},
                "listening": {},
                "firewall": {},
                "scheduled_jobs": {},
                "users": {
                    "login_users": [{"name": "operator"}],
                    "authorized_keys": {"operator": keys},
                },
            }
        response = client.post(
            f"http://127.0.0.1:8080/internal/worker/checks/{check_id}/results",
            headers={"Authorization": f"Bearer {os.environ['POCKET_WORKER_TOKEN']}"},
            json={
                "status": status,
                "summary": "Fixture collector report" if status == "ok" else "Probe unavailable",
                "duration_ms": 17,
                "ran_at": ran_at,
                "evidence": evidence,
            },
        )
        response.raise_for_status()
