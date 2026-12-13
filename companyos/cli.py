"""`companyos` / `company-in-a-box` command-line interface.

Install & launch in two commands:
    pip install .
    companyos up
"""

from __future__ import annotations

import argparse
import getpass
import hashlib
import hmac
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import webbrowser

from .bootstrap import (
    KNOWN_KEYS,
    PACKAGE_VERSION,
    companyos_home,
    detect_lan_and_tailscale_ips,
    doctor,
    ensure_setup,
    env_with_node,
    find_node_binary,
    install_mcp_into_clients,
    parse_env_file,
    resolve_app_dir,
)
from .client import CompanyOS, CompanyOSError


def _tsx_cmd(app_dir: Path, node_bin: str) -> list[str]:
    tsx_cli = app_dir / "node_modules" / "tsx" / "dist" / "cli.mjs"
    if tsx_cli.is_file():
        return [node_bin, str(tsx_cli)]
    return [node_bin, "--import", "tsx"]


def _run_pivot(sub_args: list[str], *, replace_process: bool = False, extra_env: dict[str, str] | None = None) -> int:
    app_dir = resolve_app_dir()
    node_bin, _ = find_node_binary()
    if not node_bin or not (app_dir / "node_modules" / "tsx").exists():
        res = ensure_setup(build_web=False, run_migrations=False)
        app_dir = res.app_dir
        node_bin = res.node_bin
    assert node_bin is not None

    env = {**env_with_node(node_bin), **parse_env_file(app_dir / ".env"), **(extra_env or {})}
    cmd = [*_tsx_cmd(app_dir, node_bin), "src/cli.ts", *sub_args]
    if replace_process and os.name != "nt":
        os.chdir(str(app_dir))
        os.execvpe(cmd[0], cmd, env)
    proc = subprocess.run(cmd, cwd=str(app_dir), env=env, check=False)
    return proc.returncode


def _mobile_swipe_url(env_map: dict[str, str], base_url: str, workspace_id: str = "ws_default") -> str | None:
    secret = (env_map.get("PIVOT_SWIPE_SECRET") or env_map.get("PIVOT_DASHBOARD_TOKEN") or "").strip()
    if len(secret) < 12:
        return None
    exp_ms = int((time.time() + 7 * 86400) * 1000)
    msg = f"swipe:{workspace_id}:{exp_ms}".encode("utf-8")
    import base64

    sig = base64.urlsafe_b64encode(hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).digest()).rstrip(b"=").decode("ascii")
    return f"{base_url.rstrip('/')}/os/review?ws={urllib.parse.quote(workspace_id)}&exp={exp_ms}&sig={urllib.parse.quote(sig)}"


def _wait_ready(url: str, timeout_sec: float = 35.0) -> bool:
    deadline = time.time() + timeout_sec
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{url.rstrip('/')}/healthz", timeout=1.5) as resp:
                if resp.status == 200:
                    return True
        except Exception:
            pass
        time.sleep(0.4)
    return False


def _running_client() -> CompanyOS | None:
    """Return a CompanyOS HTTP client if the local server is already running, else None."""
    try:
        app_dir = resolve_app_dir()
        env_map = parse_env_file(app_dir / ".env")
    except Exception:
        env_map = {}
    port = os.environ.get("PORT") or env_map.get("PORT") or "4747"
    base_url = (os.environ.get("COMPANYOS_URL") or f"http://127.0.0.1:{port}").rstrip("/")
    try:
        with urllib.request.urlopen(f"{base_url}/healthz", timeout=1.0) as resp:
            if resp.status != 200:
                return None
    except Exception:
        return None
    token = os.environ.get("PIVOT_DASHBOARD_TOKEN") or env_map.get("PIVOT_DASHBOARD_TOKEN") or None
    return CompanyOS(base_url=base_url, token=token, timeout=120.0)


def _run_via_live_server(fn) -> int | None:
    """Run a CLI action against the live HTTP server when running so embedded PGlite never lock-collides."""
    client = _running_client()
    if client is None:
        return None
    try:
        fn(client)
        return 0
    except CompanyOSError as err:
        print(f"CompanyOS server error ({err.status}): {err.message}", file=sys.stderr)
        return 1


def _cmd_setup(args: argparse.Namespace) -> int:
    print(f"Company in a Box v{PACKAGE_VERSION} — Self-Bootstrapping Setup")
    print("=" * 56)

    extra_env: dict[str, str] = {}
    interactive = sys.stdin.isatty() and not args.yes

    app_dir = resolve_app_dir()
    existing = parse_env_file(app_dir / ".env")

    if interactive:
        has_any_llm = any(
            bool(existing.get(k) or os.environ.get(k))
            for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENAI_COMPATIBLE_BASE_URL")
        )
        if not has_any_llm and not args.local_ai:
            print("\nModel Provider (press Enter to skip or use local Ollama):")
            print("  1) Anthropic Claude (ANTHROPIC_API_KEY)")
            print("  2) OpenAI (OPENAI_API_KEY)")
            print("  3) Google Gemini (GEMINI_API_KEY)")
            print("  4) Local Ollama / OpenAI-compatible ($0 local inference)")
            choice = input("Choose [1-4, Enter=auto]: ").strip()
            key_for = {"1": "ANTHROPIC_API_KEY", "2": "OPENAI_API_KEY", "3": "GEMINI_API_KEY"}.get(choice)
            if key_for:
                entered = getpass.getpass(f"Paste {key_for} (hidden, stored only in local .env): ").strip()
                if entered:
                    extra_env[key_for] = entered
            elif choice == "4":
                args.local_ai = True

    res = ensure_setup(
        prefer_docker=args.docker,
        local_ai=args.local_ai,
        remote_access=args.remote,
        install_mcp=args.install_mcp,
        borrow_sibling_keys=getattr(args, "borrow_keys", False),
        extra_env=extra_env,
    )

    print("\nSetup Complete")
    print(f"  Workspace     : {res.app_dir}")
    print(f"  Config (.env) : {res.env_path}")
    print(f"  Node Runtime  : {res.node_bin or 'Docker Compose'}")
    print(f"  Keys Detected : {', '.join(res.configured_keys) if res.configured_keys else 'none (dry-run / local AI ready)'}")
    if res.ollama_detected:
        print(f"  Local Ollama  : detected ({res.ollama_model})")
    if res.mcp_installed_targets:
        for t in res.mcp_installed_targets:
            print(f"  MCP Wired     : {t}")
    print("\nNext: run `companyos up` to launch Company in a Box Studio (#/studio).")
    return 0


def _cmd_up(args: argparse.Namespace) -> int:
    res = ensure_setup(
        prefer_docker=args.docker,
        local_ai=args.local_ai,
        remote_access=args.remote or args.host not in ("127.0.0.1", "localhost"),
        install_mcp=args.install_mcp,
        borrow_sibling_keys=getattr(args, "borrow_keys", False),
    )
    app_dir = res.app_dir
    env_map = parse_env_file(app_dir / ".env")
    port = str(args.port or env_map.get("PORT") or "4747")
    host = args.host or ("0.0.0.0" if args.remote else "127.0.0.1")
    local_url = f"http://127.0.0.1:{port}"
    studio_url = f"{local_url}/#/studio"

    lan_ip, ts_ip = detect_lan_and_tailscale_ips()
    phone_host = ts_ip or lan_ip
    phone_base = f"http://{phone_host}:{port}" if (phone_host and host == "0.0.0.0") else local_url
    swipe_url = _mobile_swipe_url(env_map, phone_base)

    if args.docker:
        cmd = ["docker", "compose"]
        if args.local_ai:
            cmd.extend(["--profile", "local-ai"])
        cmd.extend(["up", "-d", "--build"])
        print(f"-> Starting Company in a Box containers ({' '.join(cmd)})...")
        subprocess.run(cmd, cwd=str(app_dir), check=True)
        _wait_ready(local_url, timeout_sec=45.0)
        _print_launch_banner(studio_url, phone_base, swipe_url, env_map, host)
        if not args.no_open and sys.stdout.isatty():
            webbrowser.open(studio_url)
        return 0

    assert res.node_bin is not None
    proc_env = {
        **env_with_node(res.node_bin),
        **env_map,
        "PORT": port,
        "HOST": host,
    }
    if getattr(args, "auto", False):
        proc_env["PIVOT_AUTO_APPROVE"] = "auto"
    cmd = [*_tsx_cmd(app_dir, res.node_bin), "src/cli.ts", "serve"]

    if args.daemon:
        pid_dir = companyos_home()
        log_dir = pid_dir / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / "server.log"
        pid_file = pid_dir / "companyos.pid"
        with log_file.open("a", encoding="utf-8") as lf:
            proc = subprocess.Popen(
                cmd,
                cwd=str(app_dir),
                env=proc_env,
                stdout=lf,
                stderr=lf,
                start_new_session=True,
            )
        pid_file.write_text(str(proc.pid) + "\n", encoding="utf-8")
        if not _wait_ready(local_url, timeout_sec=25.0):
            print(f"Server started (PID {proc.pid}), still initializing — check {log_file}")
        _print_launch_banner(studio_url, phone_base, swipe_url, env_map, host)
        print(f"  Background PID: {proc.pid} (logs: {log_file} | stop: `companyos down`)")
        if not args.no_open and sys.stdout.isatty():
            webbrowser.open(studio_url)
        return 0

    _print_launch_banner(studio_url, phone_base, swipe_url, env_map, host)
    if not args.no_open and sys.stdout.isatty():
        # Open browser shortly after server binds
        subprocess.Popen(
            [sys.executable, "-c", f"import time, webbrowser; time.sleep(1.8); webbrowser.open({studio_url!r})"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    proc = subprocess.run(cmd, cwd=str(app_dir), env=proc_env, check=False)
    return proc.returncode


def _print_launch_banner(studio_url: str, phone_base: str, swipe_url: str | None, env_map: dict[str, str], host: str) -> None:
    print("\n" + "=" * 64)
    print("  Company in a Box is Ready")
    print("=" * 64)
    print(f"  Studio Canvas : {studio_url}")
    print(f"  Phone PWA     : {phone_base}/#/review  (Add to Home Screen on iOS/Android)")
    if swipe_url:
        print(f"  1-Tap Swipe   : {swipe_url}")
    print(f"  MCP HTTP      : {phone_base}/api/os/mcp")
    print("  MCP Stdio     : `companyos mcp`  (auto-wire: `companyos mcp-install`)")
    if host == "0.0.0.0" and env_map.get("PIVOT_DASHBOARD_TOKEN"):
        print("  Remote Auth   : Protected by PIVOT_DASHBOARD_TOKEN (see .env)")
    print("=" * 64 + "\n")


def _cmd_down(args: argparse.Namespace) -> int:
    app_dir = resolve_app_dir()
    pid_file = companyos_home() / "companyos.pid"
    stopped_any = False
    if pid_file.is_file():
        try:
            pid = int(pid_file.read_text(encoding="utf-8").strip())
            os.kill(pid, signal.SIGTERM)
            stopped_any = True
            print(f"Stopped background Company in a Box process (PID {pid}).")
        except ProcessLookupError:
            pass
        finally:
            pid_file.unlink(missing_ok=True)

    if args.docker and (app_dir / "docker-compose.yml").is_file():
        subprocess.run(["docker", "compose", "down"], cwd=str(app_dir), check=False)
        stopped_any = True
    if not stopped_any:
        print("No background Company in a Box daemon was running.")
    return 0


def _cmd_doctor(_args: argparse.Namespace) -> int:
    rep = doctor()
    print(f"Company in a Box Doctor (v{PACKAGE_VERSION})")
    print("-" * 48)
    print(f"  App Directory : {rep.app_dir}")
    print(f"  Python        : {rep.python_version}")
    print(f"  Node (>=22.5) : {rep.node_version or 'missing (will auto-install on `companyos setup`)'}")
    print(f"  Docker Compose: {'available' if rep.docker_compose else 'not detected'}")
    print(f"  Studio Web UI : {'built' if rep.web_built else 'not built yet'}")
    print(f"  Model Runner  : {rep.llm_mode}")
    print(f"  Keys Present  : {', '.join(rep.configured_keys) if rep.configured_keys else 'none'}")
    if rep.tailscale_ip or rep.lan_ip:
        print(f"  Phone Network : Tailscale={rep.tailscale_ip or 'n/a'} · LAN={rep.lan_ip or 'n/a'}")
    for note in rep.notes:
        print(f"  Note          : {note}")
    return 0 if rep.ok else 1


def _cmd_mobile(_args: argparse.Namespace) -> int:
    app_dir = resolve_app_dir()
    env_map = parse_env_file(app_dir / ".env")
    port = env_map.get("PORT", "4747")
    lan_ip, ts_ip = detect_lan_and_tailscale_ips()
    host = ts_ip or lan_ip or "127.0.0.1"
    base = env_map.get("PUBLIC_BASE_URL", "").strip()
    if not base or "localhost" in base or "127.0.0.1" in base:
        base = f"http://{host}:{port}"
    swipe = _mobile_swipe_url(env_map, base)
    print("Run Company in a Box From Your Phone (iPhone / Android):")
    print(f"  1. Start with remote/LAN binding:  companyos up --remote --daemon")
    print(f"  2. Installable Studio & Review PWA: {base}/#/studio")
    if swipe:
        print(f"  3. Zero-Login Signed Morning Swipe: {swipe}")
    print(f"  4. Claude Mobile / Remote MCP URL : {base}/api/os/mcp")
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="companyos",
        description="Company in a Box: self-bootstrapping autonomous Mini-Company studio, CLI & MCP server.",
    )
    p.add_argument("--version", action="version", version=f"company-in-a-box {PACKAGE_VERSION}")
    sub = p.add_subparsers(dest="cmd")

    s_setup = sub.add_parser("setup", help="Self-configure runtime, portable Node 22, .env keys, UI build & migrations.")
    s_setup.add_argument("-y", "--yes", action="store_true", help="Non-interactive unattended setup.")
    s_setup.add_argument("--docker", action="store_true", help="Configure for Docker Compose execution.")
    s_setup.add_argument("--local-ai", action="store_true", help="Configure $0 local Ollama inference.")
    s_setup.add_argument("--remote", action="store_true", help="Generate PIVOT_DASHBOARD_TOKEN for phone/LAN/VPS access.")
    s_setup.add_argument("--borrow-keys", action="store_true", help="Copy API keys from the .env files of projects next to this one (off by default; prints the names it copied).")
    s_setup.add_argument("--install-mcp", action="store_true", help="Auto-register Company in a Box MCP in Claude Desktop & Cursor.")

    s_up = sub.add_parser("up", help="Self-setup (if needed) and launch Company in a Box Studio.")
    s_up.add_argument("--docker", action="store_true", help="Run via `docker compose up -d --build`.")
    s_up.add_argument("--local-ai", action="store_true", help="Enable local Ollama AI profile.")
    s_up.add_argument("--daemon", "-d", action="store_true", help="Run in background and write ~/.companyos/companyos.pid.")
    s_up.add_argument("--remote", action="store_true", help="Bind 0.0.0.0 with token auth so your phone can connect over LAN/Tailscale.")
    s_up.add_argument("--host", default=None, help="Bind host (default 127.0.0.1, or 0.0.0.0 with --remote).")
    s_up.add_argument("--port", type=int, default=None, help="HTTP port (default 4747).")
    s_up.add_argument("--auto", action="store_true", help="Full-autonomy throwaway mode: run companies end-to-end without manual approval gates.")
    s_up.add_argument("--no-open", action="store_true", help="Do not open browser automatically.")
    s_up.add_argument("--borrow-keys", action="store_true", help="Copy API keys from the .env files of projects next to this one (off by default; prints the names it copied).")
    s_up.add_argument("--install-mcp", action="store_true", help="Also wire Company in a Box MCP into Claude Desktop & Cursor.")

    s_down = sub.add_parser("down", help="Stop background Company in a Box daemon or Docker stack.")
    s_down.add_argument("--docker", action="store_true", help="Also run `docker compose down`.")

    sub.add_parser("doctor", help="Check runtime health, model keys, phone network & UI build.")
    sub.add_parser("mobile", help="Print installable Phone PWA, signed Swipe URL & remote MCP links.")
    sub.add_parser("mcp", help="Run JSON-RPC 2.0 Company in a Box MCP server over stdio (for Claude / Cursor / Computer Use).")
    sub.add_parser("mcp-install", help="Auto-register `companyos mcp` in Claude Desktop and Cursor.")
    sub.add_parser("templates", help="List built-in forkable Open-Source Companies (`examples/`).")
    sub.add_parser("digest", help="Print the 08:45 Above-the-Line multi-company scoreboard & swipe digest.")

    s_fork = sub.add_parser("fork", help="Fork an Open-Source Company (`company.yaml`) in safe review mode.")
    s_fork.add_argument("source", help="Template slug (e.g. chicago-smb-automation) or path to company.yaml.")
    s_fork.add_argument("--localize", default=None, help="Localize for a city or vertical (e.g. 'Austin, TX HVAC').")

    s_dump = sub.add_parser("dump", help="Decompose a messy brain dump or @file into 1..N Mini-Companies.")
    s_dump.add_argument("text", help="Raw text or @path/to/notes.txt.")
    s_dump.add_argument("--max", type=int, default=5, help="Max companies to spawn (1-10).")

    s_spawn = sub.add_parser("spawn", help="Bulk-launch 1..100 throwaway companies from a file (one idea per line).")
    s_spawn.add_argument("file", help="Path to a text file with one company idea per line.")
    s_spawn.add_argument("--budget", type=float, default=5.0, help="USD spend cap per company (default 5).")

    s_hunt = sub.add_parser("hunt", help="Run the 2-stage Population-Backwards ('Follow the Money') needle funnel.")
    s_hunt.add_argument("population", help="Who to work backwards from (e.g. 'Chicago multi-location dental groups').")
    s_hunt.add_argument("--geo", default=None, help="Geography filter.")

    s_pivot = sub.add_parser("pivot", help="Pass any command directly to the underlying `pivot` CLI.")
    s_pivot.add_argument("pivot_args", nargs=argparse.REMAINDER)

    return p


def main(argv: list[str] | None = None) -> int:
    args_list = list(sys.argv[1:] if argv is None else argv)
    parser = build_parser()
    args = parser.parse_args(args_list)

    if args.cmd is None:
        # Running bare `companyos` runs non-destructive doctor / first-time setup guidance
        rep = doctor()
        if not rep.ok:
            print("First run detected — bootstrapping Company in a Box automatically...\n")
            ensure_setup()
        _cmd_doctor(args)
        print("\nQuick Commands:")
        print("  companyos up                                      # Launch Studio (#/studio)")
        print("  companyos up --remote --daemon                    # Run for Phone PWA + Morning Swipe")
        print("  companyos mcp-install                             # Wire into Claude Desktop & Cursor")
        print("  companyos fork chicago-smb-automation             # Fork an open-source company")
        return 0

    if args.cmd == "setup":
        return _cmd_setup(args)
    if args.cmd == "up":
        return _cmd_up(args)
    if args.cmd == "down":
        return _cmd_down(args)
    if args.cmd == "doctor":
        return _cmd_doctor(args)
    if args.cmd == "mobile":
        return _cmd_mobile(args)
    if args.cmd == "mcp":
        return _run_pivot(["mcp"], replace_process=True)
    if args.cmd == "mcp-install":
        installed = install_mcp_into_clients()
        if installed:
            for item in installed:
                print(f"Wired `companyos mcp` into {item}")
        else:
            print('Add to your MCP client config: {"mcpServers": {"companyos": {"command": "companyos", "args": ["mcp"]}}}')
        return 0
    if args.cmd == "templates":
        def _do_templates(c: CompanyOS) -> None:
            for t in c.templates():
                print(f"  {t.get('id', '')} — {t.get('displayName', '')}")
                if t.get("tagline"):
                    print(f"    {t['tagline']}")
        live = _run_via_live_server(_do_templates)
        return live if live is not None else _run_pivot(["company", "templates"])
    if args.cmd == "digest":
        def _do_digest(c: CompanyOS) -> None:
            d = c.digest()
            print(f"CompanyOS Digest ({d.get('generatedAt', '')})")
            print(f"  Waiting swipes : {d.get('waitingSwipes', 0)}")
            print(f"  Above the line : {len(d.get('aboveTheLine', []))}")
            if d.get("mobileReviewUrl"):
                print(f"  Mobile review  : {d['mobileReviewUrl']}")
            for co in d.get("companies", []):
                name = co.get("name") or co.get("displayName") or co.get("slug") or co.get("id")
                spent = float(co.get("spent_usd") or co.get("spentUsd") or 0)
                budget = float(co.get("budget_usd") or co.get("budgetUsd") or 0)
                print(
                    f"  - {name} [{co.get('stage', '?')}]: {co.get('calls', 0)} calls · "
                    f"{co.get('sent', 0)} sent ({co.get('positive', 0)} pos) · ${spent:.2f}/${budget:.2f}"
                )
        live = _run_via_live_server(_do_digest)
        return live if live is not None else _run_pivot(["digest"])
    if args.cmd == "fork":
        def _do_fork(c: CompanyOS) -> None:
            res = c.fork(args.source, localize=args.localize)
            print(f"Forked {res.get('displayName', args.source)} -> {res.get('testId')} ({res.get('slug')})")
        live = _run_via_live_server(_do_fork)
        if live is not None:
            return live
        cmd = ["company", "fork", args.source]
        if args.localize:
            cmd.extend(["--localize", args.localize])
        return _run_pivot(cmd)
    if args.cmd == "dump":
        def _do_dump(c: CompanyOS) -> None:
            raw = args.text
            if raw.startswith("@") and Path(raw[1:]).is_file():
                raw = Path(raw[1:]).read_text(encoding="utf-8")
            res = c.brain_dump(raw, max_companies=args.max)
            created = res.get("companies") or res.get("created") or []
            print(f"Decomposed brain dump into {len(created)} Mini-Company(s):")
            for item in created:
                print(f"  - {item.get('displayName') or item.get('slug') or item.get('testId')}")
        live = _run_via_live_server(_do_dump)
        return live if live is not None else _run_pivot(["company", "dump", args.text, "--max", str(args.max)])
    if args.cmd == "spawn":
        def _do_spawn(c: CompanyOS) -> None:
            lines = [
                line.strip()
                for line in Path(args.file).read_text(encoding="utf-8").splitlines()
                if line.strip() and not line.strip().startswith("#")
            ]
            res = c.spawn(lines, budget_usd_each=args.budget)
            spawned = res.get("spawned") or []
            print(f"Spawned {len(spawned)} autonomous company(s):")
            for item in spawned:
                print(f"  - {item.get('slug')} ({item.get('testId')})")
        live = _run_via_live_server(_do_spawn)
        return live if live is not None else _run_pivot(["import", args.file, "--budget", str(args.budget)])
    if args.cmd == "hunt":
        def _do_hunt(c: CompanyOS) -> None:
            res = c.hunt_population(args.population, geography=args.geo)
            print(f"Population hunt started: {res.get('huntId') or res.get('id') or 'ok'}")
        live = _run_via_live_server(_do_hunt)
        if live is not None:
            return live
        cmd = ["population", args.population]
        if args.geo:
            cmd.extend(["--geo", args.geo])
        return _run_pivot(cmd)
    if args.cmd == "pivot":
        rem = list(args.pivot_args)
        if rem and rem[0] == "--":
            rem = rem[1:]
        return _run_pivot(rem)

    parser.print_help()
    return 1


if __name__ == "__main__":
    sys.exit(main())
