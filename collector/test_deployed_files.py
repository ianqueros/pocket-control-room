import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

COLLECTOR = Path(__file__).resolve().with_name("pocket-collect")
LOCAL_JOB = COLLECTOR.parent.parent / "scripts" / "pocket-deployed-files"


class DeployedFilesTest(unittest.TestCase):
    def test_reports_only_regular_files_without_following_links(self):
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
            metadata = {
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
                    expected = dict.fromkeys(keys)
                    expected[keys[0]] = metadata
                    report_paths = keys if script == COLLECTOR else dict(zip(keys, map(str, paths)))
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

    def test_open_file_stays_pinned_after_atomic_replacement(self):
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

    def test_local_path_list_refuses_parent_traversal(self):
        parse_paths = runpy.run_path(str(LOCAL_JOB))["parse_paths"]
        self.assertEqual(
            parse_paths("~owner/.config/example\n"),
            {"~owner/.config/example": "/home/owner/.config/example"},
        )
        with self.assertRaises(ValueError):
            parse_paths("~owner/.config/../../elsewhere\n")


if __name__ == "__main__":
    unittest.main()
