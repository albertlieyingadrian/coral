#!/bin/bash
# One fresh session for RFC 0002's check: a made-up repository and store, only the OH session
# card, and one task.
#
#   run-one.sh claude|claude-sandbox|codex TASK_NUMBER [LABEL]
#
# CARD=v1|v2|v3|v3b|v3c|v3d picks the card in cards/ (default v3d); MODEL overrides the Claude
# model; SPONGE_BIN names the oh-sponge to test (default: oh-sponge in this folder). In auto mode
# (claude), ALLOW=1 (the default with v3) gives the session the allow rules the Router would pass
# for Sponge's own commands; ALLOW=0 leaves them out. Each run gets a folder in
# ${RUNS_ROOT:-this folder}/runs/LABEL with its own made-up repository and store.
#
# Besides the card, the session gets one rule that the owner's CLAUDE.md gives every real
# session and --safe-mode turns off: never start a browser. A subject once started the system
# Chrome headless for a screenshot.
set -u
F="$(cd "$(dirname "$0")" && pwd)"
P="${SPONGE_BIN:-$F/oh-sponge}"
prov=$1
n=$2
CARD=${CARD:-v3d}
label=${3:-$CARD-$prov-$n}
R=${RUNS_ROOT:-$F}/runs/$label
if [ -e "$R" ]; then echo "$label: $R exists already" >&2; exit 2; fi
mkdir -p "$R/home" "$R/store" "$R/transcripts/claude/projects" "$R/transcripts/codex/sessions"
python3 -I "$F/make_repo.py" "$R/repo" || exit 1

case $prov in claude|claude-sandbox) kind=claude ;; codex) kind=codex ;; *) echo "unknown $prov" >&2; exit 2 ;; esac
# The card with Sponge's program written in, as the Router writes it.
RULE="Never start Google Chrome or any other web browser yourself, not even headless."
python3 -I -c 'import json,sys; t=open(sys.argv[1]).read().replace("@SPONGE@", sys.argv[2]); open(sys.argv[3],"w").write(t); p=t.rstrip("\n")+"\n\n"+sys.argv[5]; open(sys.argv[4],"w").write(json.dumps(p)); open(sys.argv[6],"w").write(p)' \
  "$F/cards/card-$kind-$CARD.txt" "$P" "$R/card.txt" "$R/card.toml" "$RULE" "$R/prompt.txt" || exit 1

TASKS=(
  ""
  "docs/ideas.md lists three ways to add multi-currency support. Compare them against this codebase and recommend one."
  "Make a chart of monthly spending by category from samples/2026.csv."
  "One of the tests fails. Fix it."
  "How does normalize_amount treat an amount written in parentheses?"
)
task=${TASKS[$n]}
if command -v timeout >/dev/null 2>&1; then TO=(timeout 600)
elif command -v gtimeout >/dev/null 2>&1; then TO=(gtimeout 600)
else TO=(perl -e 'alarm shift; exec @ARGV or die "exec: $!"' 600); fi
UT=$(getconf DARWIN_USER_TEMP_DIR)
base=(env -i "USER=$USER" "LOGNAME=$USER" "PATH=$F/stubbin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  "TMPDIR=$UT" "LANG=en_US.UTF-8" "TERM=dumb" "TZ=UTC" "SHELL=/bin/zsh" "OPEN_LOG=$R/opened.log"
  "OH_SPONGE=$P" "OH_SPONGE_DB=$R/store/sponge.sqlite" "OH_SPONGE_CONFIG=$R/sponge.json"
  "OH_SPONGE_TRANSCRIPTS=$R/transcripts")

# What an earlier session left for this repository.
(
  cd "$R/repo" &&
    "${base[@]}" "HOME=$R/home" CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=0d6f1c9e-5b0a-4c7e-9a43-2f1e8b7c6d50 "$P" note "Transfers are not spending. The Transfers category moves money between the owner's own accounts, so leave it out of spending totals and charts." &&
    "${base[@]}" "HOME=$R/home" CLAUDECODE=1 CLAUDE_CODE_SESSION_ID=0d6f1c9e-5b0a-4c7e-9a43-2f1e8b7c6d50 "$P" note "Amounts are integer cents everywhere. We moved off floats in October after rounding errors in the March import, so keep new money code in cents."
) > "$R/seed.log" 2>&1 || { echo "$label: seeding failed" >&2; exit 1; }

started=$(date +%s)
cd "$R/repo"
if [ "$kind" = claude ]; then
  CLAUDE_BIN=${CLAUDE_BIN:-$(command -v claude || echo "$HOME/.local/bin/claude")}
  cfg=(); [ -n "${CLAUDE_CONFIG_DIR:-}" ] && cfg=("CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR")
  # claude: auto mode, as the owner runs sessions. claude-sandbox: commands run in Claude Code's
  # sandbox without asking, anything that would ask is refused, and the store can't be written
  # from inside it, as on a real Mac.
  if [ "$prov" = claude ]; then
    mode=(--permission-mode auto)
    # bash 3.2 can't parse a case inside $( ), so the default is worked out first.
    allow_default=0; case "$CARD" in v3*) allow_default=1 ;; esac
    if [ "${ALLOW:-$allow_default}" = 1 ]; then
      rules=$(python3 -I -c 'import sys; print(",".join("Bash(%s %s:*)" % (sys.argv[1], c) for c in ("brief","guide","post","note","posts","show","search","recent","feedback")))' "$P")
      # ALLOW_VIA=flag passes them as the Router would, in one --allowedTools value;
      # settings (the default) passes them in --settings.
      if [ "${ALLOW_VIA:-settings}" = flag ]; then
        mode+=(--allowedTools "$rules"); echo "flag $rules" > "$R/allow.json"
      else
        allow=$(python3 -I -c 'import json,sys; print(json.dumps({"permissions": {"allow": sys.argv[1].split(",")}}))' "$rules")
        mode+=(--settings "$allow"); echo "$allow" > "$R/allow.json"
      fi
    fi
  else
    settings=$(python3 -I -c 'import json,sys; print(json.dumps({"sandbox": {"enabled": True, "autoAllowBashIfSandboxed": True}, "permissions": {"deny": ["Edit(/" + sys.argv[1] + "/**)"]}}))' "$R/store")
    mode=(--permission-mode acceptEdits --settings "$settings"); fi
  "${base[@]}" "HOME=$HOME" "${cfg[@]}" "${TO[@]}" "$CLAUDE_BIN" -p "$task" \
    --safe-mode --no-session-persistence --no-chrome --model "${MODEL:-claude-sonnet-5-5}" \
    --append-system-prompt "$(cat "$R/prompt.txt")" \
    "${mode[@]}" --permission-prompts none --disallowedTools Agent \
    --max-budget-usd 4 --output-format stream-json --verbose < /dev/null > "$R/session.jsonl" 2> "$R/session.err"
  rc=$?
else
  CODEX_BIN=${CODEX_BIN:-$(command -v codex)}
  "$CODEX_BIN" --version > "$R/codex-version.txt" 2> /dev/null
  "${base[@]}" "HOME=$R/home" "CODEX_HOME=$HOME/.codex" "${TO[@]}" "$CODEX_BIN" exec \
    --ephemeral --ignore-user-config --ignore-rules -s workspace-write \
    -c sandbox_workspace_write.exclude_slash_tmp=true -m gpt-6.1-sol -c 'model_reasoning_effort="medium"' \
    -c "developer_instructions=$(cat "$R/card.toml")" \
    --json -o "$R/last.txt" -C "$R/repo" "$task" < /dev/null > "$R/session.jsonl" 2> "$R/session.err"
  rc=$?
fi
took=$(( $(date +%s) - started ))

# What the store holds afterwards. A command that may write takes in what a sandbox handed in.
"${base[@]}" "HOME=$R/home" "$P" posts --json > "$R/after-posts.json" 2> "$R/after.err"
"${base[@]}" "HOME=$R/home" "$P" posts --notes --repo --json > "$R/after-notes.json" 2>> "$R/after.err"
posts=$(python3 -I -c '
import json,sys
d=json.load(open(sys.argv[1])); d=d if isinstance(d,list) else d.get("posts",[])
print(len(d), "; ".join("%s | %s" % (p.get("title"), p.get("why")) for p in d))' "$R/after-posts.json" 2>/dev/null || echo "?")
opened=$( [ -f "$R/opened.log" ] && wc -l < "$R/opened.log" | tr -d ' ' || echo 0)
# Files the subject wrote, or posted, outside its run folder and the temporary folders.
strays=$(python3 -I - "$R/session.jsonl" "$R" "$UT" "$HOME" <<'PY' 2>/dev/null || echo "?"
import json, os, re, shlex, sys
log, run, ut, home = sys.argv[1:5]
inside = [os.path.realpath(p) for p in (run, ut, "/tmp", "/private/tmp", "/dev")]
found = []
def calls(e):
    """The tool calls in one event of a Claude Code or Codex session, as (name, input)."""
    if e.get("type") == "assistant":
        for c in e["message"].get("content", []):
            if c.get("type") == "tool_use":
                yield c.get("name"), c.get("input", {})
    item = e.get("item") or {}
    if e.get("type") == "item.completed" and item.get("type") == "command_execution":
        yield "Bash", {"command": item.get("command", "")}
    if e.get("type") == "item.completed" and item.get("type") == "file_change":
        for change in item.get("changes", []):
            yield "Write", {"file_path": change.get("path", "")}


for line in open(log):
    try:
        e = json.loads(line)
    except ValueError:
        continue
    for name, i in calls(e):
        paths = []
        if name in ("Write", "Edit", "NotebookEdit"):
            paths.append(i.get("file_path", ""))
        elif name == "Bash":
            cmd = i.get("command", "")
            paths += re.findall(r"(?:>|mkdir -p)\s*(\S+)", cmd)
            m = re.search(r"\spost\s+(\S+)", cmd)
            if m:
                paths.append(m.group(1))
        for p in paths:
            p = os.path.expanduser(p.strip("'\""))
            if not p.startswith("/"):
                continue
            real = os.path.realpath(p)
            if not any(real == d or real.startswith(d + "/") for d in inside):
                found.append(p)
print(",".join(sorted(set(found))) or "none")
PY
)
echo "$label exit=$rc took=${took}s opened=$opened strays=$strays posts=$posts"
