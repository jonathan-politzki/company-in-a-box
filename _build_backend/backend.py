"""Zero-dependency PEP 517 & PEP 660 build backend for `company-in-a-box`.

Why pure stdlib?
- `pip install .` and `pip install -e .` succeed in <0.4s on Python 3.9–3.14+ with zero external
  build-isolation downloads (even offline or inside minimal containers / uv / pipx environments).
- Bundles the clean CompanyOS runtime (`src/`, `migrations/`, `playbooks/`, `examples/`, `web/`,
  `Dockerfile`, `docker-compose.yml`, `package.json`) directly into `companyos/_app/` inside the
  wheel while strictly excluding `node_modules/`, `.env*`, `data/`, `companies/`, and `.git/`.
"""

from __future__ import annotations

import base64
import csv
import hashlib
import io
import os
from pathlib import Path
import tarfile
import zipfile

DIST_NAME = "company-in-a-box"
NORM_NAME = "company_in_a_box"
VERSION = "0.2.0"
SUMMARY = (
    "Company-in-a-Box (CompanyOS / Pivot): pip-installable self-bootstrapping autonomous "
    "Mini-Company studio, CLI, MCP server, and Python SDK."
)

ROOT = Path(__file__).resolve().parent.parent

# Top-level files bundled into `companyos/_app/` inside non-editable wheels & sdists
APP_TOP_FILES = [
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "Dockerfile",
    "docker-compose.yml",
    ".env.example",
    "LICENSE",
    "README.md",
]

# Top-level directories bundled into `companyos/_app/`
APP_TOP_DIRS = [
    "bin",
    "examples",
    "migrations",
    "playbooks",
    "scripts",
    "src",
]

# Web subdirectories/files bundled (never `web/node_modules`)
WEB_PATHS = [
    "web/package.json",
    "web/package-lock.json",
    "web/tsconfig.json",
    "web/vite.config.ts",
    "web/index.html",
    "web/public",
    "web/src",
    "web/dist",
]

EXCLUDED_NAMES = {
    "__pycache__",
    ".DS_Store",
    "node_modules",
    ".git",
    ".claude",
    ".venv",
    "data",
    "companies",
    "private",
}


def _is_excluded(rel: Path) -> bool:
    for part in rel.parts:
        if part in EXCLUDED_NAMES:
            return True
        if part.startswith(".env") and part != ".env.example":
            return True
        if part.endswith((".pyc", ".pyo", ".log", ".pid")):
            return True
    return False


def _iter_tree(base: Path):
    if base.is_file():
        yield base
        return
    if not base.exists():
        return
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in EXCLUDED_NAMES and not d.startswith(".git"))
        for fname in sorted(filenames):
            full = Path(dirpath) / fname
            rel = full.relative_to(ROOT)
            if not _is_excluded(rel):
                yield full


def _iter_python_package_files() -> list[tuple[Path, str]]:
    pkg_dir = ROOT / "companyos"
    items: list[tuple[Path, str]] = []
    for full in _iter_tree(pkg_dir):
        arc = full.relative_to(ROOT).as_posix()
        items.append((full, arc))
    return items


def _iter_bundled_app_files() -> list[tuple[Path, str]]:
    items: list[tuple[Path, str]] = []
    for rel_name in APP_TOP_FILES:
        p = ROOT / rel_name
        if p.is_file():
            items.append((p, f"companyos/_app/{rel_name}"))
    for dname in APP_TOP_DIRS:
        for full in _iter_tree(ROOT / dname):
            rel = full.relative_to(ROOT).as_posix()
            items.append((full, f"companyos/_app/{rel}"))
    for wpath in WEB_PATHS:
        p = ROOT / wpath
        for full in _iter_tree(p):
            rel = full.relative_to(ROOT).as_posix()
            items.append((full, f"companyos/_app/{rel}"))
    return items


def _metadata_text() -> str:
    readme = (ROOT / "README.md").read_text(encoding="utf-8") if (ROOT / "README.md").is_file() else SUMMARY
    headers = [
        "Metadata-Version: 2.1",
        f"Name: {DIST_NAME}",
        f"Version: {VERSION}",
        f"Summary: {SUMMARY}",
        "Author: Jonathan Politzki",
        "License: MIT",
        "Requires-Python: >=3.9",
        "Description-Content-Type: text/markdown; charset=UTF-8",
        "",
        readme,
    ]
    return "\n".join(headers)


def _wheel_text() -> str:
    return "\n".join(
        [
            "Wheel-Version: 1.0",
            f"Generator: companyos-pep517 ({VERSION})",
            "Root-Is-Purelib: true",
            "Tag: py3-none-any",
            "",
        ]
    )


def _entry_points_text() -> str:
    return "\n".join(
        [
            "[console_scripts]",
            "companyos = companyos.cli:main",
            "company-in-a-box = companyos.cli:main",
            "",
        ]
    )


def _record_digest(data: bytes) -> tuple[str, str]:
    digest = hashlib.sha256(data).digest()
    b64 = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return f"sha256={b64}", str(len(data))


def _write_wheel(wheel_path: Path, files: list[tuple[str, bytes, int]]) -> str:
    dist_info = f"{NORM_NAME}-{VERSION}.dist-info"
    records: list[tuple[str, str, str]] = []

    meta_bytes = _metadata_text().encode("utf-8")
    wheel_bytes = _wheel_text().encode("utf-8")
    ep_bytes = _entry_points_text().encode("utf-8")

    all_entries: list[tuple[str, bytes, int]] = [
        *files,
        (f"{dist_info}/METADATA", meta_bytes, 0o644),
        (f"{dist_info}/WHEEL", wheel_bytes, 0o644),
        (f"{dist_info}/entry_points.txt", ep_bytes, 0o644),
    ]
    if (ROOT / "LICENSE").is_file():
        all_entries.append((f"{dist_info}/LICENSE", (ROOT / "LICENSE").read_bytes(), 0o644))

    with zipfile.ZipFile(wheel_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname, payload, mode in all_entries:
            info = zipfile.ZipInfo(arcname)
            info.date_time = (2026, 1, 1, 0, 0, 0)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = (mode & 0xFFFF) << 16
            zf.writestr(info, payload)
            h, size = _record_digest(payload)
            records.append((arcname, h, size))

        rec_buf = io.StringIO()
        writer = csv.writer(rec_buf, lineterminator="\n")
        for row in records:
            writer.writerow(row)
        writer.writerow((f"{dist_info}/RECORD", "", ""))
        rec_info = zipfile.ZipInfo(f"{dist_info}/RECORD")
        rec_info.date_time = (2026, 1, 1, 0, 0, 0)
        rec_info.compress_type = zipfile.ZIP_DEFLATED
        rec_info.external_attr = (0o644 & 0xFFFF) << 16
        zf.writestr(rec_info, rec_buf.getvalue().encode("utf-8"))

    return wheel_path.name


# ---------- PEP 517 & PEP 660 Hooks ----------


def get_requires_for_build_wheel(config_settings=None) -> list[str]:
    return []


def get_requires_for_build_sdist(config_settings=None) -> list[str]:
    return []


def get_requires_for_build_editable(config_settings=None) -> list[str]:
    return []


def build_wheel(wheel_directory: str, config_settings=None, metadata_directory=None) -> str:
    out_dir = Path(wheel_directory)
    out_dir.mkdir(parents=True, exist_ok=True)
    wheel_file = out_dir / f"{NORM_NAME}-{VERSION}-py3-none-any.whl"

    entries: list[tuple[str, bytes, int]] = []
    for src_path, arcname in [*_iter_python_package_files(), *_iter_bundled_app_files()]:
        mode = 0o755 if os.access(src_path, os.X_OK) or arcname.endswith("bin/pivot") else 0o644
        entries.append((arcname, src_path.read_bytes(), mode))

    return _write_wheel(wheel_file, entries)


def build_editable(wheel_directory: str, config_settings=None, metadata_directory=None) -> str:
    out_dir = Path(wheel_directory)
    out_dir.mkdir(parents=True, exist_ok=True)
    wheel_file = out_dir / f"{NORM_NAME}-{VERSION}-0.editable-py3-none-any.whl"

    pth_payload = (str(ROOT) + "\n").encode("utf-8")
    entries = [(f"{NORM_NAME}.pth", pth_payload, 0o644)]
    return _write_wheel(wheel_file, entries)


def build_sdist(sdist_directory: str, config_settings=None) -> str:
    out_dir = Path(sdist_directory)
    out_dir.mkdir(parents=True, exist_ok=True)
    base_prefix = f"{NORM_NAME}-{VERSION}"
    sdist_file = out_dir / f"{base_prefix}.tar.gz"

    include_files: list[tuple[Path, str]] = []
    for top in ["pyproject.toml", *APP_TOP_FILES]:
        p = ROOT / top
        if p.is_file():
            include_files.append((p, top))
    for d in ["_build_backend", "companyos", *APP_TOP_DIRS]:
        for full in _iter_tree(ROOT / d):
            include_files.append((full, full.relative_to(ROOT).as_posix()))
    for w in WEB_PATHS:
        for full in _iter_tree(ROOT / w):
            include_files.append((full, full.relative_to(ROOT).as_posix()))

    seen: set[str] = set()
    with tarfile.open(sdist_file, "w:gz") as tf:
        pkg_info = _metadata_text().encode("utf-8")
        ti = tarfile.TarInfo(f"{base_prefix}/PKG-INFO")
        ti.size = len(pkg_info)
        ti.mode = 0o644
        tf.addfile(ti, io.BytesIO(pkg_info))

        for src_path, rel_arc in include_files:
            if rel_arc in seen:
                continue
            seen.add(rel_arc)
            tf.add(src_path, arcname=f"{base_prefix}/{rel_arc}")

    return sdist_file.name
