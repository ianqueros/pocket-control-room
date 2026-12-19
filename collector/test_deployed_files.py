import hashlib
import json
import os
import pwd
import runpy
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

COLLECTOR = Path(__file__).resolve().with_name("pocket-collect")
LOCAL_JOB = COLLECTOR.parent.parent / "scripts" / "host" / "pocket-deployed-files"


class DeployedFilesTest(unittest.TestCase):
    def test_reports_only_regular_files_without_following_links(self) -> None:
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            regular = root / "regular"
            content = b"managed file\x00\n"
            regular.write_bytes(content)
            regular.chmod(0o640)
            mtime = 1_700_000_000
            os.utime(regular, (mtime, mtime))
            (root / "link").symlink_to(regular)
            (root / "parent-link").symlink_to(root, target_is_directory=True)
            os.mkfifo(root / "fifo")
            paths = [
                regular,
                root / "missing",
                root / "link",
                root / "parent-link" / "regular",
                root / "fifo",
                root,
            ]
            metadata: dict[str, int | str] = {
                "sha256": hashlib.sha256(content).hexdigest(),
                "size": len(content),
                "mode": "0640",
                "owner": os.getuid(),
                "mtime": mtime,
            }

            for script in (COLLECTOR, LOCAL_JOB):
                with self.subTest(script=script.name):
                    keys = [
                        str(path) if script == COLLECTOR else f"~owner/path-{i}"
                        for i, path in enumerate(paths)
                    ]
                    expected: dict[str, dict[str, int | str] | None] = dict.fromkeys(keys)
                    expected[keys[0]] = metadata
                    report_paths: list[str] | dict[str, str] = keys
                    if script == LOCAL_JOB:
                        report_paths = dict(zip(keys, map(str, paths), strict=True))
                    # A timeout also catches regressions that open the FIFO for data.
                    invocation = subprocess.run(
                        [
                            sys.executable,
                            "-c",
                            "import json, runpy, sys; "
                            "job = runpy.run_path(sys.argv[1]); "
                            "print(json.dumps(job['deployed_files'](json.loads(sys.argv[2]))))",
                            str(script),
                            json.dumps(report_paths),
                        ],
                        capture_output=True,
                        check=True,
                        text=True,
                        timeout=3,
                    )
                    self.assertEqual(json.loads(invocation.stdout), {"files": expected})

    def test_open_file_stays_pinned_after_atomic_replacement(self) -> None:
        for script in (COLLECTOR, LOCAL_JOB):
            with self.subTest(script=script.name), TemporaryDirectory() as tmp:
                root = Path(tmp).resolve()
                managed, replacement = root / "managed", root / "replacement"
                managed.write_bytes(b"old inode")
                replacement.write_bytes(b"replacement inode")
                job = runpy.run_path(str(script))
                with job["open_regular"](str(managed)) as opened:
                    replacement.replace(managed)
                    self.assertEqual(opened.read(), b"old inode")
                later = job["file_metadata"](str(managed))
                self.assertEqual(later["sha256"], hashlib.sha256(b"replacement inode").hexdigest())

    def test_local_path_list_resolves_only_the_configured_home(self) -> None:
        parse_paths = runpy.run_path(str(LOCAL_JOB))["parse_paths"]
        account = pwd.getpwuid(os.getuid())
        key = f"~{account.pw_name}/.config/example"
        self.assertEqual(
            parse_paths(f"{key}\n", account.pw_name), {key: f"{account.pw_dir}/.config/example"}
        )
        for invalid in (
            "~another-user/.config/example",
            f"~{account.pw_name}/.config/../../elsewhere",
            f"{account.pw_dir}/.config/example",
            "/etc//example",
            "/etc/example\n/etc/example",
        ):
            with self.subTest(path=invalid), self.assertRaises(ValueError):
                parse_paths(invalid, account.pw_name)
        with self.assertRaises(ValueError):
            parse_paths(key)


if __name__ == "__main__":
    unittest.main()
