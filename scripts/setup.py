#!/usr/bin/env python3
"""easy-websearch setup — one-command onboarding.

Zero dependencies (stdlib only). Python >= 3.11.

  python3 scripts/setup.py                detect agent dirs → install → verify
  python3 scripts/setup.py --dir <path>   install into a specific skills dir
                                          (repeatable)
  python3 scripts/setup.py --list         only show detected dirs
  python3 scripts/setup.py --no-doctor    skip the post-install network probe

What it does:
  1. Finds agent skill directories that exist (~/.claude/skills,
     ~/.agents/skills, project-level .claude/skills, .agents/skills).
     If none exist, defaults to ~/.claude/skills.
  2. Copies the publishable skill files into <dir>/easy-websearch (the same
     allow-list as package.json "files"). Existing installs are updated in
     place.
  3. Runs the doctor health check from the installed copy and prints a
     summary (unless --no-doctor).
  4. Prints what to do next (talk to your agent; optional keys).
"""
import argparse
import contextlib
import json
import os
import shutil
import subprocess
import sys

script_dir = os.path.dirname(os.path.abspath(__file__))
skill_root = os.path.dirname(script_dir)  # the folder to install
NAME = "easy-websearch"

# Runtime allow-list, kept in lockstep with package.json "files". A setup
# install must ship exactly what npm would publish: never tests, CI config,
# docs, sandbox, caches or a stray *.tgz.
ENTRIES = ("bin", "scripts", "references", "server.mjs", "SKILL.md",
           "package.json", "README.md", "README.zh-CN.md", "CHANGELOG.md",
           "LICENSE")
SKIP_DIRS = {"__pycache__", ".ruff_cache", "node_modules"}


def copy_entry(src: str, dest: str) -> None:
    try:
        if os.path.isdir(src):
            os.makedirs(dest, exist_ok=True)
            for name in os.listdir(src):
                s = os.path.join(src, name)
                d = os.path.join(dest, name)
                if os.path.isdir(s):
                    if name in SKIP_DIRS:
                        continue
                    copy_entry(s, d)
                else:
                    if name.endswith((".pyc", ".pyo")):
                        continue
                    shutil.copy2(s, d)
        else:
            shutil.copy2(src, dest)
    except OSError as e:
        raise OSError(f"copy failed at {src}: {e}") from e


def copy_tree(src: str, dest: str) -> None:
    try:
        os.makedirs(dest, exist_ok=True)
        for name in ENTRIES:
            s = os.path.join(src, name)
            if os.path.exists(s):
                copy_entry(s, os.path.join(dest, name))
    except OSError as e:
        raise OSError(f"install failed at {src}: {e}") from e


def same_place(a: str, b: str) -> bool:
    try:
        return os.path.realpath(a) == os.path.realpath(b)
    except OSError:
        return False


def main() -> None:
    # Windows pipes default to the ANSI code page (GBK on zh-CN), which cannot
    # encode the ✓/✗/– markers below. Force UTF-8 so a redirected/piped setup
    # does not die with UnicodeEncodeError.
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            with contextlib.suppress(ValueError):
                reconfigure(encoding="utf-8", errors="replace")

    p = argparse.ArgumentParser(description="easy-websearch one-command setup")
    p.add_argument("--dir", action="append", default=[],
                   help="install into this skills directory (repeatable)")
    p.add_argument("--list", action="store_true", help="only show detected dirs")
    p.add_argument("--no-doctor", action="store_true",
                   help="skip the post-install doctor network probe")
    args = p.parse_args()

    home = os.path.expanduser("~")
    xdg_config = os.environ.get("XDG_CONFIG_HOME") or os.path.join(home, ".config")
    candidates = [
        (os.path.join(home, ".claude", "skills"), "Claude Code (user)"),
        (os.path.join(home, ".agents", "skills"), "Agent Skills standard (user)"),
        (os.path.join(home, ".codex", "skills"), "Codex CLI (user)"),
        (os.path.join(home, ".pi", "agent", "skills"), "Pi Coding Agent (user)"),
        (os.path.join(xdg_config, "opencode", "skills"), "OpenCode (user)"),
        (os.path.join(os.getcwd(), ".claude", "skills"), "Claude Code (project)"),
        (os.path.join(os.getcwd(), ".agents", "skills"), "Agent Skills standard (project)"),
    ]
    detected = [(d, w) for d, w in candidates if os.path.isdir(d)]

    if args.list:
        print("Detected agent skill directories:")
        for d, w in detected:
            print(f"  {d}  ({w})")
        if not detected:
            print("  (none found — setup will default to ~/.claude/skills)")
        if args.dir:
            print("Explicit --dir targets:", ", ".join(args.dir))
        return

    if args.dir:
        targets = [(os.path.abspath(d), "explicit --dir") for d in args.dir]
    elif detected:
        targets = detected
    else:
        d, w = candidates[0]
        print(f"No agent skill directories found — using {d} ({w}).")
        targets = [(d, w)]

    print(f"Installing {NAME} from {skill_root}\n")
    installed = []
    for tdir, who in targets:
        dest = os.path.join(tdir, NAME)
        if same_place(skill_root, dest):
            print(f"  – {dest}  (this IS the source copy — skipped)")
            continue
        existed = os.path.isdir(dest)
        try:
            os.makedirs(tdir, exist_ok=True)
            copy_tree(skill_root, dest)
            installed.append(dest)
            print(f"  ✓ {dest}  ({'updated' if existed else 'installed'})  [{who}]")
        except OSError as e:
            print(f"  ✗ {dest}  FAILED: {e}", file=sys.stderr)
    if not installed:
        print("\nNothing was installed (source == target, or all targets failed).",
              file=sys.stderr)
        sys.exit(1)

    if args.no_doctor:
        print("\nSkipping doctor (--no-doctor). Run it later: "
              "python3 scripts/doctor.py\n")
    else:
        print("\nVerifying with doctor...\n")
        doctor_script = os.path.join(os.path.dirname(installed[0]), NAME, "scripts", "doctor.py")
        summary_line = "doctor could not run — run it manually: python3 scripts/doctor.py"
        try:
            probe = subprocess.run(
                [sys.executable, doctor_script, "--json", "--timeout", "8"],
                capture_output=True, text=True, timeout=120,
            )
            if probe.returncode in (0, 1):
                d = json.loads(probe.stdout)
                ok = [e["engine"] for e in d["engines"] if e["status"] == "OK"]
                warned = sum(1 for e in d["engines"] if e["status"] == "WARN")
                failed = [e["engine"] for e in d["engines"] if e["status"] == "FAIL"]
                skipped = sum(1 for e in d["engines"] if e["status"] == "SKIP")
                summary_line = (f"engines OK: {', '.join(ok) or 'none'}"
                                + f" | WARN (transient): {warned}"
                                + (f" | FAILED: {', '.join(failed)} (other engines cover them; "
                                   f"see README Troubleshooting)" if failed else "")
                                + f" | skipped (no key): {skipped}")
        except (OSError, subprocess.TimeoutExpired, ValueError) as e:
            summary_line = f"doctor did not run cleanly: {e}"
        print(f"  {summary_line}\n")

    print("Done. Now just talk to your agent — no configuration needed:\n"
          '  "帮我查一下 rust async runtime 的最新资料"\n'
          '  "search for the latest webgpu news"\n'
          '  "读一下这个网页的内容: https://..."\n\n'
          "Optional upgrades (never required): set BRAVE_API_KEY, TAVILY_API_KEY,\n"
          "SERPER_API_KEY, EXA_API_KEY, FIRECRAWL_API_KEY, BOCHA_API_KEY, METASO_API_KEY,\n"
          "LINKUP_API_KEY, or OLLAMA_API_KEY — engines join automatically.\n"
          'Troubleshooting: README "Troubleshooting" section, or python3 scripts/doctor.py')


if __name__ == "__main__":
    main()
