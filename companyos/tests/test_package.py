"""Tests for the zero-dependency PEP 517/660 wheel builder, `pip install`, bootstrap & CLI."""

from __future__ import annotations

from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parent.parent.parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "companyos" / "_build"))

import backend as pep517_backend  # noqa: E402
from companyos.bootstrap import _bundled_tree_fingerprint, doctor, parse_env_file, resolve_app_dir, upsert_env_values  # noqa: E402
from companyos.cli import build_parser, main as cli_main  # noqa: E402


class CompanyOSPythonPackageTests(unittest.TestCase):
    def test_pep517_wheel_bundles_clean_runtime_and_excludes_secrets(self) -> None:
        with tempfile.TemporaryDirectory(prefix="companyos-whl-") as tmp:
            whl_name = pep517_backend.build_wheel(tmp)
            whl_path = Path(tmp) / whl_name
            self.assertTrue(whl_path.is_file())

            with zipfile.ZipFile(whl_path, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("companyos/__init__.py", names)
                self.assertIn("companyos/cli.py", names)
                self.assertIn("companyos/bootstrap.py", names)
                self.assertIn("companyos/client.py", names)
                self.assertIn("companyos/_app/package.json", names)
                self.assertIn("companyos/_app/src/cli.ts", names)
                self.assertIn("companyos/_app/migrations/014_company_os.sql", names)
                self.assertIn("companyos/_app/examples/chicago-smb-automation/company.yaml", names)
                self.assertIn("company_in_a_box-0.2.0.dist-info/entry_points.txt", names)
                self.assertIn("company_in_a_box-0.2.0.dist-info/RECORD", names)

                # Strict zero-secret / zero-PII / zero-bloat checks
                for entry in names:
                    self.assertNotIn("node_modules/", entry)
                    self.assertNotIn("companyos/_app/data/", entry)
                    self.assertNotIn("companyos/_app/companies/", entry)
                    self.assertFalse(entry.endswith("/.env"), f"Wheel must never bundle .env: {entry}")

    def test_pep660_editable_wheel_and_sdist_build_cleanly(self) -> None:
        with tempfile.TemporaryDirectory(prefix="companyos-edit-") as tmp:
            edit_name = pep517_backend.build_editable(tmp)
            sdist_name = pep517_backend.build_sdist(tmp)
            self.assertTrue((Path(tmp) / edit_name).is_file())
            self.assertTrue((Path(tmp) / sdist_name).is_file())

            with zipfile.ZipFile(Path(tmp) / edit_name, "r") as zf:
                pth = zf.read("company_in_a_box.pth").decode("utf-8").strip()
                self.assertEqual(Path(pth).resolve(), ROOT)

    def test_pip_install_into_target_directory_succeeds_offline(self) -> None:
        with tempfile.TemporaryDirectory(prefix="companyos-pip-target-") as tmp:
            proc = subprocess.run(
                [
                    sys.executable,
                    "-m",
                    "pip",
                    "install",
                    "--no-build-isolation",
                    "--no-deps",
                    "--target",
                    tmp,
                    str(ROOT),
                ],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, msg=f"pip install failed:\n{proc.stdout}\n{proc.stderr}")
            self.assertTrue((Path(tmp) / "companyos" / "cli.py").is_file())
            self.assertTrue((Path(tmp) / "companyos" / "_app" / "src" / "cli.ts").is_file())
            self.assertTrue((Path(tmp) / "bin" / "companyos").is_file())
            self.assertTrue((Path(tmp) / "bin" / "company-in-a-box").is_file())

    def test_env_upsert_and_doctor_and_cli_commands(self) -> None:
        self.assertEqual(resolve_app_dir(), ROOT)
        rep = doctor()
        self.assertEqual(rep.app_dir, ROOT)
        self.assertIsNotNone(rep.node_version)

        with tempfile.TemporaryDirectory(prefix="companyos-env-") as tmp:
            tmpl = Path(tmp) / ".env.example"
            env_p = Path(tmp) / ".env"
            tmpl.write_text("ANTHROPIC_API_KEY=\nPORT=4747\n", encoding="utf-8")
            upsert_env_values(env_p, tmpl, {"PORT": "4949", "PIVOT_SWIPE_SECRET": "abc123secret456"})
            parsed = parse_env_file(env_p)
            self.assertEqual(parsed["PORT"], "4949")
            self.assertEqual(parsed["PIVOT_SWIPE_SECRET"], "abc123secret456")

        parser = build_parser()
        ns = parser.parse_args(["fork", "chicago-smb-automation", "--localize", "Austin, TX"])
        self.assertEqual(ns.cmd, "fork")
        self.assertEqual(ns.localize, "Austin, TX")
        self.assertEqual(cli_main(["mobile"]), 0)

    def test_bundled_tree_fingerprint_detects_content_changes_at_same_version(self) -> None:
        with tempfile.TemporaryDirectory(prefix="companyos-fp-") as tmp:
            root = Path(tmp) / "_app"
            (root / "src").mkdir(parents=True)
            cli_ts = root / "src" / "cli.ts"
            cli_ts.write_text("export const version = 1;\n", encoding="utf-8")
            fp1 = _bundled_tree_fingerprint(root)
            self.assertEqual(fp1, _bundled_tree_fingerprint(root))

            cli_ts.write_text("export const version = 2;\n", encoding="utf-8")
            fp2 = _bundled_tree_fingerprint(root)
            self.assertNotEqual(fp1, fp2, "Reinstalling at the same version must produce a new fingerprint when files change")


if __name__ == "__main__":
    unittest.main()
