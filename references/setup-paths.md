# Resolving the skill directory and runtime

SKILL.md states the rule; this file holds the exact snippets. Use the directory
that contains the `SKILL.md` the current host actually loaded. Many hosts expose
this path in the skill metadata or tool context. Keep that path as `SKILL_DIR`
even when several copies of easy-websearch are installed. The copy that was
loaded is the executable contract for this turn.

If the host does not expose a loaded path, use an explicit override, then scan
the common user locations. Do not use a scan result in preference to a loaded
path.

```bash
if [ -n "${EASY_WEBSEARCH_SKILL_DIR:-}" ]; then
  SKILL_DIR=$EASY_WEBSEARCH_SKILL_DIR
else
  CODEX_SKILL="${CODEX_HOME:-$HOME/.codex}/skills/easy-websearch"
  OPENCODE_SKILL="${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills/easy-websearch"
  DSH_SKILL="${DSH_HOME:-$HOME/.dsh}/skills/easy-websearch"
  for d in . ./easy-websearch ../easy-websearch \
      "$HOME/.agents/skills/easy-websearch" \
      "$HOME/.claude/skills/easy-websearch" \
      "$HOME/.cursor/skills/easy-websearch" \
      "$HOME/.gemini/skills/easy-websearch" \
      "$HOME/.pi/agent/skills/easy-websearch" \
      "$DSH_SKILL" "$CODEX_SKILL" "$OPENCODE_SKILL"; do
    if [ -f "$d/scripts/search.mjs" ] || [ -f "$d/scripts/search.py" ]; then
      SKILL_DIR=$(cd "$d" && pwd); break
    fi
  done
fi
[ -n "${SKILL_DIR:-}" ] || echo SKILL_NOT_FOUND
```

On Windows PowerShell, set the host-loaded directory explicitly and invoke the
script with that full path. UTF-8 mode avoids mangled Chinese output in a GBK
console:

```powershell
$SkillDir = $env:EASY_WEBSEARCH_SKILL_DIR
if (-not (Test-Path -LiteralPath (Join-Path $SkillDir "scripts/search.mjs"))) {
  throw "SKILL_NOT_FOUND"
}
$env:PYTHONUTF8 = "1"
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
node (Join-Path $SkillDir "scripts/search.mjs") "query" --json
```

When the host exposes its loaded path, use that literal path in `$SkillDir`
instead of relying on the override. Both runtimes are zero-dependency twins.
Prefer `node`. Fall back to an executable `python3` or `python`. Do not trust
`command -v python3` alone on Windows because the Microsoft Store stub exits 49.

```bash
(node -v >/dev/null 2>&1 && echo NODE_OK) \
  || (python3 -c "import sys" >/dev/null 2>&1 && echo PY3_OK) \
  || (python -c "import sys" >/dev/null 2>&1 && echo PY_OK)
```

`SKILL_NOT_FOUND`, or no runtime at all, means **stop and tell the user**.
Never invent search results.

Cooldown and page-cache files default to
`${XDG_CACHE_HOME:-$HOME/.cache}/easy-websearch` — that is
`~/.cache/easy-websearch` unless `XDG_CACHE_HOME` is set. Override
`XDG_CACHE_HOME` only when needed.
