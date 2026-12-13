"""Self-bootstrapping installer, portable Node 22 provisioner, key discovery & MCP auto-wirer.

Pure Python 3.9+ standard library: zero external Python dependencies required.
"""

from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import json
import os
from pathlib import Path
import platform
import secrets
import shutil
import socket
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request

NODE_FALLBACK_VERSION = "v22.14.0"
MIN_NODE_MAJOR_MINOR = (22, 5)
PACKAGE_VERSION = "0.2.0"

KNOWN_KEYS = [
    ("ANTHROPIC_API_KEY", "Anthropic Claude (primary reasoning)"),
    ("OPENAI_API_KEY", "OpenAI (embeddings / GPT runner)"),
    ("GEMINI_API_KEY", "Google Gemini runner"),
    ("EXA_API_KEY", "Exa web & population URL verification"),
    ("APOLLO_API_KEY", "Apollo verified B2B contact search"),
    ("INSTANTLY_API_KEY", "Instantly isolated cold-email sending"),
    ("STRIPE_SECRET_KEY", "Stripe Connect & Checkout billing"),
    ("JEAN_API_KEY", "Jean synthetic digital twins & human panels"),
    ("GITHUB_TOKEN", "GitHub OSS index & repo provisioning"),
    ("CLOUDFLARE_API_TOKEN", "Cloudflare DNS & domain routing"),
]


@dataclass
class SetupResult:
    app_dir: Path
    env_path: Path
    node_bin: str | None
    docker_available: bool
    ollama_detected: bool
    ollama_model: str | None
    configured_keys: list[str]
    dashboard_token_set: bool
    mcp_installed_targets: list[str] = field(default_factory=list)


@dataclass
class DoctorReport:
    ok: bool
    app_dir: Path
    python_version: str
    node_version: str | None
    docker_compose: bool
    web_built: bool
    env_exists: bool
    llm_ready: bool
    llm_mode: str
    configured_keys: list[str]
    lan_ip: str | None
    tailscale_ip: str | None
    notes: list[str] = field(default_factory=list)


def companyos_home() -> Path:
    custom = os.environ.get("COMPANYOS_HOME", "").strip()
    return Path(custom).expanduser().resolve() if custom else (Path.home() / ".companyos")


def resolve_app_dir() -> Path:
    """Locate the live Company in a Box TypeScript workspace, extracting bundled wheel assets if needed."""
    env_dir = os.environ.get("COMPANYOS_APP_DIR", "").strip()
    if env_dir:
        p = Path(env_dir).expanduser().resolve()
        if (p / "package.json").is_file() and (p / "src" / "cli.ts").is_file():
            return p

    # 1. Editable install or running directly inside the git checkout
    pkg_parent = Path(__file__).resolve().parent.parent
    if (pkg_parent / "package.json").is_file() and (pkg_parent / "src" / "cli.ts").is_file():
        return pkg_parent

    # 2. Current working directory is a Company in a Box checkout
    cwd = Path.cwd().resolve()
    if (cwd / "package.json").is_file() and (cwd / "src" / "cli.ts").is_file():
        return cwd

    # 3. Wheel install: sync `companyos/_app` into `~/.companyos/app`
    bundled = Path(__file__).resolve().parent / "_app"
    target = companyos_home() / "app"
    stamp = target / ".companyos-version"
    if bundled.is_dir():
        expected_stamp = f"{PACKAGE_VERSION}:{_bundled_tree_fingerprint(bundled)}"
        needs_sync = not (target / "src" / "cli.ts").is_file()
        if not needs_sync:
            current_stamp = stamp.read_text(encoding="utf-8").strip() if stamp.is_file() else ""
            needs_sync = current_stamp != expected_stamp
        if needs_sync:
            _sync_bundled_tree(bundled, target)
            stamp.write_text(expected_stamp + "\n", encoding="utf-8")
        return target

    raise RuntimeError(
        "Could not locate Company in a Box runtime files. Run inside the repository or reinstall via `pip install .`."
    )


def _bundled_tree_fingerprint(src: Path) -> str:
    """Deterministic SHA-256 content hash of bundled `_app/` files so reinstalls refresh even at the same version."""
    h = hashlib.sha256()
    skip = {"data", "companies", "private", ".env", "node_modules", "__pycache__"}
    files: list[Path] = []
    for path in src.rglob("*"):
        if not path.is_file():
            continue
        rel = path.relative_to(src)
        if any(part in skip for part in rel.parts):
            continue
        files.append(path)
    for path in sorted(files, key=lambda p: p.relative_to(src).as_posix()):
        rel_str = path.relative_to(src).as_posix()
        h.update(rel_str.encode("utf-8"))
        h.update(b"\0")
        h.update(path.read_bytes())
        h.update(b"\0")
    return h.hexdigest()[:16]


def _sync_bundled_tree(src: Path, dst: Path) -> None:
    """Copy clean code from wheel `_app/` into `~/.companyos/app`, preserving `data/`, `.env`, and `companies/`."""
    dst.mkdir(parents=True, exist_ok=True)
    preserve = {"data", "companies", "private", ".env", "node_modules"}
    for item in src.iterdir():
        if item.name in preserve:
            continue
        dest_item = dst / item.name
        if item.is_dir():
            if dest_item.exists():
                shutil.rmtree(dest_item)
            shutil.copytree(item, dest_item)
        else:
            shutil.copy2(item, dest_item)


def _parse_node_version(raw: str) -> tuple[int, int, int] | None:
    v = raw.strip().lstrip("v")
    parts = v.split(".")
    if len(parts) < 2:
        return None
    try:
        return (int(parts[0]), int(parts[1]), int(parts[2].split("-")[0]) if len(parts) > 2 else 0)
    except ValueError:
        return None


def find_node_binary() -> tuple[str | None, str | None]:
    """Return `(node_executable, version_str)` for system Node >= 22.5 or `~/.companyos/runtime/node`."""
    candidates: list[str] = []
    managed = companyos_home() / "runtime" / "node" / "bin" / "node"
    if managed.is_file():
        candidates.append(str(managed))
    which_node = shutil.which("node")
    if which_node:
        candidates.append(which_node)

    for cand in candidates:
        try:
            out = subprocess.check_output([cand, "-v"], stderr=subprocess.DEVNULL, text=True, timeout=5).strip()
            parsed = _parse_node_version(out)
            if parsed and (parsed[0], parsed[1]) >= MIN_NODE_MAJOR_MINOR:
                return cand, out
        except Exception:
            continue
    return None, None


def install_portable_node(log=print) -> str:
    """Download & SHA-256-verify official Node 22 LTS into `~/.companyos/runtime/node` (no sudo required)."""
    sys_name = platform.system().lower()
    machine = platform.machine().lower()

    os_tag = {"darwin": "darwin", "linux": "linux"}.get(sys_name)
    arch_tag = {"arm64": "arm64", "aarch64": "arm64", "x86_64": "x64", "amd64": "x64"}.get(machine)
    if not os_tag or not arch_tag:
        raise RuntimeError(
            f"Automatic portable Node install supports macOS/Linux (x64/arm64); detected {sys_name}/{machine}. "
            "Install Node.js >= 22.5 from https://nodejs.org or run with `--docker`."
        )

    archive_stem = f"node-{NODE_FALLBACK_VERSION}-{os_tag}-{arch_tag}"
    tar_name = f"{archive_stem}.tar.gz"
    base_url = f"https://nodejs.org/dist/{NODE_FALLBACK_VERSION}"

    log(f"-> Installing portable Node {NODE_FALLBACK_VERSION} ({os_tag}-{arch_tag}) into ~/.companyos/runtime/node ...")
    shasums_text = _http_get_text(f"{base_url}/SHASUMS256.txt", timeout=20)
    expected_sha: str | None = None
    for line in shasums_text.splitlines():
        parts = line.strip().split()
        if len(parts) == 2 and parts[1].lstrip("*") == tar_name:
            expected_sha = parts[0].lower()
            break
    if not expected_sha:
        raise RuntimeError(f"Could not find SHA-256 entry for {tar_name} in official SHASUMS256.txt")

    runtime_dir = companyos_home() / "runtime"
    runtime_dir.mkdir(parents=True, exist_ok=True)
    target_link = runtime_dir / "node"

    with tempfile.TemporaryDirectory(prefix="companyos-node-") as tmp:
        tar_path = Path(tmp) / tar_name
        _download_file(f"{base_url}/{tar_name}", tar_path, timeout=120)
        actual_sha = hashlib.sha256(tar_path.read_bytes()).hexdigest().lower()
        if actual_sha != expected_sha:
            raise RuntimeError(f"SHA-256 mismatch for {tar_name}: expected {expected_sha}, got {actual_sha}")

        with tarfile.open(tar_path, "r:gz") as tf:
            for member in tf.getmembers():
                member_path = (Path(tmp) / member.name).resolve()
                if not str(member_path).startswith(str(Path(tmp).resolve())):
                    raise RuntimeError("Refused unsafe path in Node archive")
            tf.extractall(tmp)

        extracted = Path(tmp) / archive_stem
        if target_link.exists():
            shutil.rmtree(target_link)
        shutil.move(str(extracted), str(target_link))

    node_bin = target_link / "bin" / "node"
    if not node_bin.is_file():
        raise RuntimeError("Portable Node extraction succeeded, but bin/node was not found.")
    return str(node_bin)


def env_with_node(node_bin: str | None) -> dict[str, str]:
    env = dict(os.environ)
    if node_bin:
        node_dir = str(Path(node_bin).resolve().parent)
        cur_path = env.get("PATH", "")
        if node_dir not in cur_path.split(os.pathsep):
            env["PATH"] = f"{node_dir}{os.pathsep}{cur_path}" if cur_path else node_dir
    return env


def has_docker_compose() -> bool:
    if not shutil.which("docker"):
        return False
    try:
        res = subprocess.run(
            ["docker", "compose", "version"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
        return res.returncode == 0
    except Exception:
        return False


def detect_local_ollama() -> tuple[bool, str | None]:
    base = os.environ.get("OLLAMA_BASE_URL", "http://127.0.0.1:11434").rstrip("/")
    try:
        raw = _http_get_text(f"{base}/api/tags", timeout=1.5)
        data = json.loads(raw)
        models = [m.get("name") for m in data.get("models", []) if isinstance(m, dict) and m.get("name")]
        return True, (str(models[0]) if models else "llama3.3")
    except Exception:
        return False, None


def parse_env_file(path: Path) -> dict[str, str]:
    out: dict[str, str] = {}
    if not path.is_file():
        return out
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, _, v = line.partition("=")
        k = k.strip()
        v = v.strip()
        if len(v) >= 2 and ((v[0] == '"' and v[-1] == '"') or (v[0] == "'" and v[-1] == "'")):
            v = v[1:-1]
        if k:
            out[k] = v
    return out


def upsert_env_values(env_path: Path, template_path: Path, updates: dict[str, str]) -> None:
    if not env_path.is_file():
        if template_path.is_file():
            shutil.copy2(template_path, env_path)
        else:
            env_path.write_text("", encoding="utf-8")

    lines = env_path.read_text(encoding="utf-8").splitlines()
    applied: set[str] = set()
    new_lines: list[str] = []

    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in updates:
                new_lines.append(f"{key}={updates[key]}")
                applied.add(key)
                continue
        new_lines.append(line)

    missing = [k for k in updates if k not in applied]
    if missing:
        if new_lines and new_lines[-1].strip():
            new_lines.append("")
        new_lines.append("# Added by `companyos setup`")
        for k in missing:
            new_lines.append(f"{k}={updates[k]}")

    env_path.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
    try:
        os.chmod(env_path, 0o600)
    except OSError:
        pass


def detect_lan_and_tailscale_ips() -> tuple[str | None, str | None]:
    lan_ip: str | None = None
    tailscale_ip: str | None = None
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.settimeout(0.2)
            s.connect(("8.8.8.8", 80))
            cand = s.getsockname()[0]
            if cand and not cand.startswith("127."):
                lan_ip = cand
    except Exception:
        pass

    ts_bin = shutil.which("tailscale")
    if ts_bin:
        try:
            out = subprocess.check_output([ts_bin, "ip", "-4"], stderr=subprocess.DEVNULL, text=True, timeout=2).strip()
            first = out.splitlines()[0].strip() if out else ""
            if first:
                tailscale_ip = first
        except Exception:
            pass
    return lan_ip, tailscale_ip


def install_mcp_into_clients(command_bin: str | None = None) -> list[str]:
    """Wire Company in a Box MCP server into Claude Desktop and Cursor config files safely."""
    cmd = command_bin or shutil.which("companyos") or sys.executable
    args = ["mcp"] if (cmd.endswith("companyos") or cmd.endswith("company-in-a-box")) else ["-m", "companyos.cli", "mcp"]
    entry = {"command": cmd, "args": args}

    targets: list[tuple[str, Path]] = []
    home = Path.home()
    sys_name = platform.system().lower()
    if sys_name == "darwin":
        targets.append(("Claude Desktop", home / "Library" / "Application Support" / "Claude" / "claude_desktop_config.json"))
    elif sys_name == "windows":
        appdata = Path(os.environ.get("APPDATA", str(home)))
        targets.append(("Claude Desktop", appdata / "Claude" / "claude_desktop_config.json"))
    else:
        targets.append(("Claude Desktop", home / ".config" / "Claude" / "claude_desktop_config.json"))

    targets.append(("Cursor", home / ".cursor" / "mcp.json"))

    installed: list[str] = []
    for label, cfg_path in targets:
        # Only create/modify if parent dir exists (for Claude) or always for ~/.cursor if present
        if label == "Claude Desktop" and not cfg_path.parent.exists():
            continue
        cfg_path.parent.mkdir(parents=True, exist_ok=True)
        data: dict = {}
        if cfg_path.is_file():
            try:
                data = json.loads(cfg_path.read_text(encoding="utf-8"))
                shutil.copy2(cfg_path, cfg_path.with_suffix(".json.bak"))
            except Exception:
                continue
        if not isinstance(data, dict):
            continue
        servers = data.setdefault("mcpServers", {})
        if isinstance(servers, dict):
            servers["companyos"] = entry
            cfg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
            installed.append(f"{label} ({cfg_path})")
    return installed


def ensure_setup(
    *,
    prefer_docker: bool = False,
    local_ai: bool = False,
    remote_access: bool = False,
    borrow_sibling_keys: bool = False,
    install_mcp: bool = False,
    build_web: bool = True,
    run_migrations: bool = True,
    extra_env: dict[str, str] | None = None,
    log=print,
) -> SetupResult:
    """Idempotent self-setup: provisions Node/deps, discovers keys or local Ollama, builds UI & migrates DB."""
    app_dir = resolve_app_dir()
    docker_ok = has_docker_compose()
    node_bin, _ = find_node_binary()

    if not prefer_docker and not node_bin:
        if docker_ok:
            log("-> Node.js >= 22.5 not found; Docker Compose is available (or installing portable Node 22)...")
        node_bin = install_portable_node(log=log)

    run_env = env_with_node(node_bin)
    npm_bin = str(Path(node_bin).parent / "npm") if node_bin and (Path(node_bin).parent / "npm").is_file() else (shutil.which("npm", path=run_env.get("PATH")) or "npm")

    # 1. Install root & web npm dependencies if missing
    if not prefer_docker:
        if not (app_dir / "node_modules" / "tsx").exists():
            log("-> Installing Company in a Box backend dependencies (npm install)...")
            subprocess.run([npm_bin, "install", "--no-audit", "--no-fund"], cwd=str(app_dir), env=run_env, check=True)
        if build_web and not (app_dir / "web" / "dist" / "index.html").is_file():
            if not (app_dir / "web" / "node_modules").exists():
                log("-> Installing Studio web dependencies...")
                subprocess.run([npm_bin, "--prefix", "web", "install", "--no-audit", "--no-fund"], cwd=str(app_dir), env=run_env, check=True)
            log("-> Building Company in a Box Studio PWA (web/dist)...")
            subprocess.run([npm_bin, "run", "web:build"], cwd=str(app_dir), env=run_env, check=True)

    # 2. Prepare `.env` with borrowed keys, environment keys, cryptographic secrets, and local Ollama fallback
    env_path = app_dir / ".env"
    template_path = app_dir / ".env.example"
    if not env_path.is_file() and template_path.is_file():
        shutil.copy2(template_path, env_path)

    if borrow_sibling_keys and node_bin and (app_dir / "scripts" / "borrow-keys.mjs").is_file():
        # Only when asked for (--borrow-keys): copies API keys found in the .env files of neighbouring projects.
        # Its output (names only, never values) is shown, so nothing is copied without the person seeing it.
        log("-> Copying API keys from neighbouring projects' .env files (--borrow-keys)...")
        subprocess.run([node_bin, "scripts/borrow-keys.mjs"], cwd=str(app_dir), env=run_env, check=False)

    existing = parse_env_file(env_path)
    updates: dict[str, str] = {}

    for key_name, _ in KNOWN_KEYS:
        if not existing.get(key_name) and os.environ.get(key_name, "").strip():
            updates[key_name] = os.environ[key_name].strip()

    if not existing.get("PIVOT_SWIPE_SECRET"):
        updates["PIVOT_SWIPE_SECRET"] = secrets.token_hex(24)

    if remote_access and not existing.get("PIVOT_DASHBOARD_TOKEN"):
        updates["PIVOT_DASHBOARD_TOKEN"] = f"pvo_{secrets.token_urlsafe(24)}"

    ollama_ok, ollama_model = detect_local_ollama()
    merged_preview = {**existing, **updates, **(extra_env or {})}
    has_cloud_llm = any(
        bool(merged_preview.get(k, "").strip())
        for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY")
    )
    if (local_ai or (ollama_ok and not has_cloud_llm)) and not merged_preview.get("OPENAI_COMPATIBLE_BASE_URL"):
        updates["OPENAI_COMPATIBLE_BASE_URL"] = "http://127.0.0.1:11434/v1"
        chosen = ollama_model or "llama3.3"
        updates["PIVOT_MODEL_SMART"] = f"ollama:{chosen}"
        updates["PIVOT_MODEL_FAST"] = f"ollama:{chosen}"

    if extra_env:
        updates.update(extra_env)

    if updates:
        upsert_env_values(env_path, template_path, updates)

    final_env = parse_env_file(env_path)
    configured_keys = [k for k, _ in KNOWN_KEYS if final_env.get(k, "").strip()]

    # 3. Apply Postgres / embedded PGlite migrations idempotently
    if run_migrations and not prefer_docker and node_bin and (app_dir / "node_modules" / "tsx").exists():
        tsx_cli = app_dir / "node_modules" / "tsx" / "dist" / "cli.mjs"
        if tsx_cli.is_file():
            subprocess.run(
                [node_bin, str(tsx_cli), "src/cli.ts", "migrate"],
                cwd=str(app_dir),
                env={**run_env, **final_env},
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )

    mcp_targets = install_mcp_into_clients() if install_mcp else []

    return SetupResult(
        app_dir=app_dir,
        env_path=env_path,
        node_bin=node_bin,
        docker_available=docker_ok,
        ollama_detected=ollama_ok,
        ollama_model=ollama_model,
        configured_keys=configured_keys,
        dashboard_token_set=bool(final_env.get("PIVOT_DASHBOARD_TOKEN", "").strip()),
        mcp_installed_targets=mcp_targets,
    )


def doctor() -> DoctorReport:
    app_dir = resolve_app_dir()
    node_bin, node_ver = find_node_binary()
    docker_ok = has_docker_compose()
    env_path = app_dir / ".env"
    env_map = {**parse_env_file(env_path), **{k: v for k, v in os.environ.items() if v}}
    configured_keys = [k for k, _ in KNOWN_KEYS if env_map.get(k, "").strip()]
    ollama_ok, ollama_model = detect_local_ollama()

    if env_map.get("ANTHROPIC_API_KEY"):
        llm_ready, llm_mode = True, "Anthropic Claude"
    elif env_map.get("OPENAI_API_KEY"):
        llm_ready, llm_mode = True, "OpenAI"
    elif env_map.get("GEMINI_API_KEY"):
        llm_ready, llm_mode = True, "Google Gemini"
    elif env_map.get("OPENAI_COMPATIBLE_BASE_URL") or ollama_ok:
        llm_ready, llm_mode = True, f"Local / OpenAI-compatible ({ollama_model or env_map.get('OPENAI_COMPATIBLE_BASE_URL')})"
    else:
        llm_ready, llm_mode = False, "None configured (set ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY or start Ollama)"

    web_built = (app_dir / "web" / "dist" / "index.html").is_file()
    lan_ip, ts_ip = detect_lan_and_tailscale_ips()

    notes: list[str] = []
    if not node_bin and not docker_ok:
        notes.append("Run `companyos setup` to auto-install portable Node 22 LTS.")
    if not web_built:
        notes.append("Run `companyos setup` to build the Company in a Box Studio UI.")
    if not llm_ready:
        notes.append("No LLM key detected yet; you can configure keys in `companyos setup` or inside #/studio.")

    ok = bool((node_bin or docker_ok) and web_built)
    return DoctorReport(
        ok=ok,
        app_dir=app_dir,
        python_version=platform.python_version(),
        node_version=node_ver,
        docker_compose=docker_ok,
        web_built=web_built,
        env_exists=env_path.is_file(),
        llm_ready=llm_ready,
        llm_mode=llm_mode,
        configured_keys=configured_keys,
        lan_ip=lan_ip,
        tailscale_ip=ts_ip,
        notes=notes,
    )


def _http_get_text(url: str, timeout: float = 10.0) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": f"companyos/{PACKAGE_VERSION}"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8")


def _download_file(url: str, dest: Path, timeout: float = 120.0) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": f"companyos/{PACKAGE_VERSION}"})
    with urllib.request.urlopen(req, timeout=timeout) as resp, dest.open("wb") as out:
        shutil.copyfileobj(resp, out)
