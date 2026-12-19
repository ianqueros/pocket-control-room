import json
import runpy
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

COLLECTOR = Path(__file__).resolve().with_name("pocket-collect")


class JobsTest(unittest.TestCase):
    def setUp(self) -> None:
        module = runpy.run_path(str(COLLECTOR))
        self.collect = module["scheduled_jobs"]
        self.drift = module["deployed_files"]
        self.namespace = self.collect.__globals__

    def test_dual_section_accepts_only_jobs_objects_and_redacts_query_failure(self) -> None:
        settings = json.dumps(
            {
                "container": "db",
                "database": "jobs",
                "role": "reader",
                "rollback_section": "old_jobs",
            }
        ).encode()
        sql = b"SELECT '{}'::jsonb"
        expected: dict[str, object] = {"scheduled_jobs": {"failed": []}, "old_jobs": {"failed": []}}
        with (
            # The collector requires root-owned files and an existing container. Its SQL is
            # exercised separately on PostgreSQL; script only the psql boundary in this test.
            patch.dict(
                self.namespace,
                read_private=lambda path, _: settings if path.endswith(".json") else sql,
            ),
            patch.object(subprocess, "run") as psql,
        ):
            psql.return_value.stdout = json.dumps(expected).encode()
            self.assertEqual(self.collect(), expected)
            psql.return_value.stdout = json.dumps(expected | {"host": {}}).encode()
            self.assertEqual(
                self.collect(),
                dict.fromkeys(expected, {"error": "Invalid scheduled jobs query output"}),
            )
            psql.side_effect = subprocess.CalledProcessError(1, ["psql"], stderr=b"private SQL")
            self.assertEqual(
                self.collect(), dict.fromkeys(expected, {"error": "Could not query scheduled jobs"})
            )

    def test_drift_includes_both_job_inputs_when_either_is_present(self) -> None:
        with TemporaryDirectory() as tmp:
            config, sql = (str(Path(tmp, name)) for name in ("jobs.json", "jobs.sql"))
            with patch.dict(
                self.namespace, DEPLOYED_FILE_PATHS=(), JOBS_CONFIG=config, JOBS_SQL=sql
            ):
                self.assertEqual(self.drift(), {"files": {}})
                Path(config).write_bytes(b"{}")
                expected = {config: self.namespace["file_metadata"](config), sql: None}
                self.assertEqual(self.drift(), {"files": expected})
