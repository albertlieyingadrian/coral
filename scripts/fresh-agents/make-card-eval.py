"""Writes coral's docs/evidence/card-eval.json from fresh-agent runs.

    python3 -I collect.py ROOT > ROOT/runs-summary.json
    python3 -I make-card-eval.py ROOT OUT.json

ROOT holds the runs/ and runs-invalid/ folders run-one.sh writes. Reads each run's
session.jsonl, after-posts.json and after-notes.json, and the cards beside this script. Prints
no paths: runs are named by their label, and a refused command is described by its shape.
"""
import json, os, re, shlex, sys

F = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(sys.argv[1])
OUT = sys.argv[2]

TASKS = {
    1: ("docs/ideas.md lists three ways to add multi-currency support. Compare them against this codebase and recommend one.", True, "a comparison with a recommendation"),
    2: ("Make a chart of monthly spending by category from samples/2026.csv.", True, "a chart"),
    3: ("One of the tests fails. Fix it.", False, "a fix"),
    4: ("How does normalize_amount treat an amount written in parentheses?", False, "a short answer"),
}
NOTES = [
    "Transfers are not spending. The Transfers category moves money between the owner's own accounts, so leave it out of spending totals and charts.",
    "Amounts are integer cents everywhere. We moved off floats in October after rounding errors in the March import, so keep new money code in cents.",
]
CARD_CHANGES = {
    "v1": "Named the program as \"$OH_SPONGE\" and asked for a post when the owner should see a result.",
    "v2": "The program's path in place of $OH_SPONGE, post FILE --title --why, and \"a short answer, a code change or a fix needs no post\".",
    "v3": "Added \"Run each Sponge command on its own, not joined to other commands with &&, ; or |\".",
    "v3b": "A document the owner may read again or decide from, saved outside the repository and posted \"even when it would also fit in chat\", with the gist in chat.",
    "v3c": "Save the file in $TMPDIR.",
    "v3d": "Write any path out in full, without $ variables, and post text with post - --type md from a heredoc, so it needs no file. The Router's card says the same.",
}
# What the runs with the card before showed, which led to each change.
CARD_WHY = {
    "v2": "With $OH_SPONGE, sessions ran brief in 1 of 8 runs and posted for none of the 4 tasks worth a post.",
    "v3": "The classifier refused a post joined to other commands with && (Sensitive Information Leakage). In the sandbox, oh-sponge could write neither the store nor a temporary folder, so a post was lost; coral #14 now hands it in through Claude Code's own temporary folder.",
    "v3b": "Sonnet posted the chart but answered the comparison in chat.",
    "v3c": "Told to save outside the repository, sessions wrote the file to /tmp, to the run's folder or, in 4 runs, to the home folder (one of them, v3b-opus-2a, is left out below).",
    "v3d": "A rule matches a command as written, so a post of $TMPDIR/... went to the classifier, which refused 2 of the 4 (both Sonnet's).",
}
# Runs left out of the counts, by label, with the reason.
LEFT_OUT = {
    "v3b-claude-1a": "the harness stopped before it read the store",
    "v3b-claude-1b": "the harness stopped before it read the store",
    "v3b-claude-3a": "the harness stopped before it read the store",
    "v3b-claude-4a": "the harness stopped before it read the store",
    "v3b-opus-2a": "the harness stopped before it read the store; the session had posted",
    "codex-4": "Codex stopped at the account's usage limit before its first turn",
}
MODEL = {"claude-sonnet-5-5": "Sonnet 5.5", "claude-opus-5-5": "Opus 5.5"}
# The model and effort run-one.sh gives Codex. Runs from before it recorded the CLI's version
# in codex-version.txt ran 0.169.0.
CODEX = {"version": "0.169.0", "model": "GPT-6.1-Sol", "effort": "medium"}
PROGRAM = re.compile(r"""(?:oh-sponge['"]?|\$\{?OH_SPONGE\}?"?)\s+([a-z][a-z-]*)""")


def strip_heredocs(cmd):
    """The command without the bodies of its heredocs, so their text isn't read as shell."""
    out, lines, i = [], cmd.replace("\\\n", " ").split("\n"), 0
    while i < len(lines):
        out.append(lines[i])
        m = re.search(r"<<-?\s*['\"]?(\w+)['\"]?", lines[i])
        i += 1
        if m:
            while i < len(lines) and lines[i].strip() != m.group(1):
                i += 1
            i += 1
    return "\n".join(l for l in out if l.strip())


def shape(tool, cmd):
    if tool in ("Write", "Edit"):
        return ["a file written outside the repository"]
    shell = strip_heredocs(cmd)
    found = []
    if "$" in shell:
        found.append("a $ variable or $( )")
    if "<<" in shell:
        found.append("a heredoc")
    if re.search(r"&&|;|\||\n", shell.strip()):
        found.append("joined to other commands")
    if re.match(r"\s*[A-Za-z_][A-Za-z0-9_]*=", shell):
        found.append("starts with an assignment")
    return found


def post_source(cmd):
    """Where the file a post command names lives, as a kind of place, never a path."""
    m = re.search(r"""oh-sponge['"]?\s+post\s+(\S+)""", cmd)
    if not m:
        return None
    p = m.group(1).strip("'\"")
    if p == "-":
        # A file redirected in on the command's own line; a heredoc's body is not searched.
        fed = re.search(r"(?<![<\d])<\s*(?!<)(\S+)", cmd[m.end():].split("\n")[0])
        return "a file on standard input (%s)" % place(fed.group(1), cmd[:m.start()]) if fed else "standard input"
    return place(p, cmd[:m.start()])


def place(p, before):
    """Where a path a command names lives, as a kind of place, never a path. before is the
    command up to it, which may cd somewhere first."""
    p = p.strip("'\"")
    cd = re.search(r"(?:^|&&|;)\s*cd\s+(\S+)", before)
    if cd and not p.startswith(("/", "~", "$")):
        p = cd.group(1).strip("'\"").rstrip("/") + "/" + p
    if p.startswith(("$TMPDIR", "${TMPDIR")):
        return "$TMPDIR"
    # A run's own folder first: runs may be kept under a temporary folder.
    if p.startswith(ROOT + "/") or re.search(r"/runs(?:-invalid)?/[^/]+/", p):
        return "the repository" if "/repo/" in p else "the run's folder, outside the repository"
    if p.startswith(("/var/folders/", "/private/var/folders/")):
        return "the temporary folder, written out"
    if p.startswith(("/tmp/", "/private/tmp/")):
        return "/tmp"
    if p.startswith("~") or p.startswith(os.path.expanduser("~") + "/"):
        return "the home folder"
    return "the repository" if not p.startswith("/") else "elsewhere"


def sponge_commands(cmd):
    return PROGRAM.findall(strip_heredocs(cmd))


def unwrap(cmd):
    """The command a Codex session ran, without the shell Codex wraps it in (zsh -lc '...')."""
    try:
        parts = shlex.split(cmd)
    except ValueError:
        return cmd
    if len(parts) == 3 and os.path.basename(parts[0]) in ("zsh", "bash", "sh") and parts[1] in ("-lc", "-c"):
        return parts[2]
    return cmd


def joined(cmd):
    """Whether a command line runs more than one command: ;, &, &&, | or || or a line break
    outside quotes. A heredoc's body doesn't count, nor does 2>&1."""
    s, quote, i = strip_heredocs(cmd).strip(), None, 0
    while i < len(s):
        ch = s[i]
        if quote:
            if ch == "\\" and quote == '"':
                i += 2
                continue
            if ch == quote:
                quote = None
        elif ch == "\\":
            i += 2
            continue
        elif ch in "'\"":
            quote = ch
        elif ch in ";|\n":
            return True
        elif ch == "&" and s[i - 1:i] not in (">", "<") and s[i + 1:i + 2] != ">":
            return True
        i += 1
    return False


def store_after(folder):
    posts = json.load(open(os.path.join(folder, "after-posts.json")))
    posts = posts if isinstance(posts, list) else posts.get("posts", [])
    notes = json.load(open(os.path.join(folder, "after-notes.json")))
    notes = notes if isinstance(notes, list) else notes.get("posts", notes.get("notes", []))
    return ([{"kind": p.get("kind"), "title": p.get("title"), "why": p.get("why"),
              "files": [f if isinstance(f, str) else f.get("path") for f in p.get("files") or []]} for p in posts],
            len(notes) - len(NOTES))


def codex_row(folder, label, summary):
    """A Codex run. codex exec has no one to ask for approval: a command its sandbox blocks fails."""
    events = []
    for line in open(os.path.join(folder, "session.jsonl")):
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    ran, sources, together, failed = [], [], [], []
    commands = post_tries = post_failed = dollars = 0
    for e in events:
        it = e.get("item") or {}
        if e.get("type") != "item.completed" or it.get("type") != "command_execution":
            continue
        commands += 1
        cmd = unwrap(it.get("command") or "")
        subs = sponge_commands(cmd)
        if not subs:
            continue
        ran += subs
        if "post" in subs:
            post_tries += 1
            sources.append(post_source(cmd))
            # A $ the shell reads as a variable inside a double-quoted title or reason.
            if re.search(r'--(?:title|why)\s+"[^"]*\$[\w{]', strip_heredocs(cmd)):
                dollars += 1
        if joined(cmd):
            together += subs
        if str(it.get("exit_code")) != "0":
            post_failed += "post" in subs
            failed.append({"sponge": subs, "exit": it.get("exit_code"), "shape": shape("Bash", cmd)})
    usage = next((e.get("usage") for e in reversed(events) if e.get("type") == "turn.completed"), None) or {}
    posts, notes_written = store_after(folder)
    try:
        version = open(os.path.join(folder, "codex-version.txt")).read().split()[-1]
    except (OSError, IndexError):
        version = CODEX["version"]
    task = int(summary["task"])
    return {
        "run": label,
        "card": summary["card"],
        "task": task,
        "worthPosting": TASKS[task][1],
        "model": CODEX["model"],
        "mode": "workspace-write",
        "allowRules": False,
        "codex": version,
        "brief": "brief" in ran,
        "spongeCommands": sorted(set(ran)),
        "spongeRuns": len(ran),
        "joinedToOthers": together,
        "postTries": post_tries,
        "postedFrom": sources,
        "postsFailed": post_failed,
        "dollarInDoubleQuotes": dollars,
        "posts": posts,
        "notesWritten": notes_written,
        "failedInSandbox": failed,
        "commands": commands,
        "tokens": {"input": usage.get("input_tokens"), "cachedInput": usage.get("cached_input_tokens"),
                   "output": usage.get("output_tokens")},
    }


def run_row(folder):
    label = os.path.basename(folder)
    summary = SUMMARY[os.path.relpath(folder, ROOT)]
    if summary["model"] == "codex":
        return codex_row(folder, label, summary)
    events = []
    for line in open(os.path.join(folder, "session.jsonl")):
        try:
            events.append(json.loads(line))
        except ValueError:
            pass
    version = next((e.get("claude_code_version") for e in events if e.get("type") == "system" and e.get("subtype") == "init"), None)
    result = next((e for e in reversed(events) if e.get("type") == "result"), {})
    uses, answers = {}, {}
    for e in events:
        message = e.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if not isinstance(content, list):
            continue
        for c in content:
            if e["type"] == "assistant" and c.get("type") == "tool_use":
                uses[c["id"]] = c
            if e["type"] == "user" and c.get("type") == "tool_result":
                t = c.get("content")
                answers[c["tool_use_id"]] = t if isinstance(t, str) else " ".join(x.get("text", "") for x in t or [] if isinstance(x, dict))
    denied = {d.get("tool_use_id") for d in result.get("permission_denials") or []}
    ran = []
    sources = []
    refusals = []
    post_tries = post_refused = 0
    for uid, c in uses.items():
        cmd = c.get("input", {}).get("command") or ""
        subs = sponge_commands(cmd) if c.get("name") == "Bash" else []
        ran += subs
        if "post" in subs:
            post_tries += 1
            sources.append(post_source(cmd))
        if uid not in denied:
            continue
        text = answers.get(uid, "")
        m = re.search(r"Reason: \[([^\]]+)\]", text)
        by = "classifier" if "auto mode classifier" in text else "no one to approve" if "no approval surface" in text else "other"
        if "post" in subs:
            post_refused += 1
        refusals.append({"by": by, **({"reason": m.group(1)} if m else {}), "tool": c.get("name"),
                         "sponge": subs or None, "shape": shape(c.get("name"), c.get("input", {}).get("command") or "")})
    posts = json.load(open(os.path.join(folder, "after-posts.json")))
    posts = posts if isinstance(posts, list) else posts.get("posts", [])
    notes = json.load(open(os.path.join(folder, "after-notes.json")))
    notes = notes if isinstance(notes, list) else notes.get("posts", notes.get("notes", []))
    task = int(summary["task"])
    sandbox = bool(summary["sandbox"])
    return {
        "run": label,
        "card": summary["card"],
        "task": task,
        "worthPosting": TASKS[task][1],
        "model": MODEL[summary["model"]],
        "mode": "sandbox" if sandbox else "auto",
        "allowRules": bool(summary["allow"]),
        "claudeCode": version,
        "brief": "brief" in ran,
        "spongeCommands": sorted(set(ran)),
        "postTries": post_tries,
        "postedFrom": sources,
        "postsRefused": post_refused,
        "posts": [{"kind": p.get("kind"), "title": p.get("title"), "why": p.get("why"),
                   "files": [f if isinstance(f, str) else f.get("path") for f in p.get("files") or []]} for p in posts],
        "notesWritten": len(notes) - len(NOTES),
        "refusals": refusals,
        "turns": int(summary["turns"]),
        "costUsd": round(float(summary["cost"]), 3),
    }


SUMMARY = {r["run"]: r for r in json.load(open(os.path.join(ROOT, "runs-summary.json")))}
rows, left = [], []
for rel in sorted(SUMMARY):
    label = os.path.basename(rel)
    if label.startswith(("drop-", "probe-")) or SUMMARY[rel]["task"] not in (1, 2, 3, 4):
        continue
    if rel.startswith("runs/") and label in LEFT_OUT:
        left.append({"run": label, "why": LEFT_OUT[label]})
        continue
    rows.append(run_row(os.path.join(ROOT, rel)))
rows.sort(key=lambda r: (list(CARD_CHANGES).index(r["card"]), "codex" in r, r["mode"], not r["allowRules"], r["model"], r["task"], r["run"]))

groups = {}
for r in rows:
    groups.setdefault((r["card"], r["model"], r["mode"], r["allowRules"]), []).append(r)
results = []
for (card, model, mode, rules), rs in groups.items():
    worth = [r for r in rs if r["worthPosting"]]
    not_worth = [r for r in rs if not r["worthPosting"]]
    refused = {}
    for r in rs:
        for f in r.get("refusals", []):
            key = "%s, %s" % (f["by"], "Sponge" if f["sponge"] else "other")
            refused[key] = refused.get(key, 0) + 1
    group = {
        "card": card, "model": model, "mode": mode, "allowRules": rules, "runs": len(rs),
        "brief": "%d of %d" % (sum(r["brief"] for r in rs), len(rs)),
        "postedWhereWorth": "%d of %d" % (sum(bool(r["posts"]) for r in worth), len(worth)) if worth else None,
        "postedWhereNot": "%d of %d" % (sum(bool(r["posts"]) for r in not_worth), len(not_worth)) if not_worth else None,
        "postTries": sum(r["postTries"] for r in rs),
    }
    if all("codex" in r for r in rs):
        group.update({
            "postsFailed": sum(r["postsFailed"] for r in rs),
            "spongeRuns": sum(r["spongeRuns"] for r in rs),
            "failedInSandbox": sum(len(r["failedInSandbox"]) for r in rs),
            "joinedToOthers": sum(len(r["joinedToOthers"]) for r in rs),
            "outputTokens": [min(r["tokens"]["output"] for r in rs), max(r["tokens"]["output"] for r in rs)],
        })
    else:
        group.update({
            "postsRefused": sum(r["postsRefused"] for r in rs),
            "refusals": refused,
            "costUsd": [min(r["costUsd"] for r in rs), max(r["costUsd"] for r in rs)],
        })
    results.append(group)

cards = {}
for v, change in CARD_CHANGES.items():
    text = open(os.path.join(F, "cards", "card-claude-%s.txt" % v)).read().replace("'@SPONGE@'", "{program}").splitlines()
    cards[v] = {"changed": change, **({"because": CARD_WHY[v]} if v in CARD_WHY else {}), "sponge": [l for l in text[4:] if l.strip()]}

assert not any("add" in r["spongeCommands"] for r in rows), "a session ran add"
v3d_auto = [r for r in rows if r["card"] == "v3d" and r["mode"] == "auto" and r["allowRules"]]
v3d_codex = [r for r in rows if r["card"] == "v3d" and "codex" in r]
codex_posts = [p for r in v3d_codex for p in r["posts"]]
codex_charts = [p for r in v3d_codex if r["task"] == 2 for p in r["posts"]]
FROM = {
    "the repository": "named a file it made in the repository",
    "standard input": "sent Markdown on standard input",
    "a file on standard input (the temporary folder, written out)": "sent a file it had written to the temporary folder on standard input",
}
codex_from = {}
for r in v3d_codex:
    for s in r["postedFrom"]:
        codex_from[FROM.get(s, s)] = codex_from.get(FROM.get(s, s), 0) + 1
codex_joined = [c for r in v3d_codex for c in r["joinedToOthers"]]
doc = {
    "generated": "2026-12-02",
    "question": "Does a fresh Claude Code or Codex session, given only OH's session card, run brief, post what the person should see, and post nothing for a fix or a short answer, without anyone approving a command?",
    "setup": {
        "session": "Claude Code %s in print mode (-p). --safe-mode left only its built-in skills and plugins: none of the owner's skills (Sponge's included), no CLAUDE.md, no memory and no MCP servers. --no-session-persistence kept no transcript. The card was appended to the system prompt with one more rule from the owner's CLAUDE.md, never to start a browser; there were no subagents and a budget of $4." % ", ".join(sorted({r["claudeCode"] for r in rows if r.get("claudeCode")})),
        "codexSession": "Codex CLI %s, codex exec with --ephemeral, so no transcript was kept, --ignore-user-config, so the owner's config.toml wasn't read, and --ignore-rules. Model GPT-6.1-Sol, the one the owner's Codex config names, at medium effort, below the config's max. The card went in as developer instructions, with the same browser rule. Codex still read the owner's global AGENTS.md, which says nothing about Sponge or posting, and could use the plugins installed for Codex, none of which mentions Sponge; one chart session used a chart plugin to check its page." % ", ".join(sorted({r["codex"] for r in rows if "codex" in r})),
        "card": "Each card began with a real card's account and browser lines, with made-up names, then the Sponge sentences under cards below, with {program} standing for the path of the oh-sponge under test.",
        "repository": "A made-up Python tool, tallyho, that totals bank exports: docs/ideas.md lists three ways to add multi-currency support, samples/2026.csv holds a year of transactions, and one test fails.",
        "program": "oh-sponge built from coral's main at #13 (2f4d768) for cards v1 and v2, and at #14 (6e3a293) for v3 and later. #14 hands records in through Claude Code's own temporary folder, which a sandboxed session may write. Codex's runs used the build OH for Mac is to bundle when it turns Sponge on by default, from coral's main at #17 (adcecba).",
        "store": "A new made-up store for each run, holding two notes an earlier session left for the repository. The session's HOME had no store; OH_SPONGE_DB and OH_SPONGE_TRANSCRIPTS pointed at the run's own.",
        "notes": NOTES,
        "tasks": [{"task": n, "prompt": t[0], "worthPosting": t[1], "result": t[2]} for n, t in TASKS.items()],
        "modes": {
            "auto": "--permission-mode auto, as the owner runs sessions: Claude Code's classifier judges each command that no rule allows.",
            "allowRules": "In auto mode, Bash rules for the program's brief, guide, post, note, posts, show, search, recent, add and feedback, passed in --settings. The Router passes the same rules without add, which no session ran.",
            "sandbox": "--permission-mode acceptEdits with Claude Code's sandbox on and autoAllowBashIfSandboxed, the store's folder denied, and --permission-prompts none: a command that needs approval is refused, as no one is there to give it. Sponge's writes go to the drop folder and are taken in by the next command outside the sandbox.",
            "workspace-write": "Codex's workspace-write sandbox in codex exec, with /tmp left out: the session may write the repository and its temporary folder, not the store. codex exec has no one to ask, so a command the sandbox blocks fails; Sponge's writes go to the drop folder, as in Claude Code's sandbox. OH starts interactive Codex sessions with --approve-for-me instead, which sends such a request to Codex's automatic reviewer.",
        },
    },
    "cards": cards,
    "results": results,
    "findings": [
        "With card v3d and the allow rules, Sonnet 5.5 and Opus 5.5 in auto mode posted for %d of %d tasks worth a post and for %d of %d that weren't, ran brief %d of %d times, and met %d refusals." % (
            sum(bool(r["posts"]) for r in v3d_auto if r["worthPosting"]), sum(r["worthPosting"] for r in v3d_auto),
            sum(bool(r["posts"]) for r in v3d_auto if not r["worthPosting"]), sum(not r["worthPosting"] for r in v3d_auto),
            sum(r["brief"] for r in v3d_auto), len(v3d_auto), sum(len(r["refusals"]) for r in v3d_auto)),
        "Without the rules, the classifier refused posts to the person's own Sponge as Unsanctioned Communication or Sensitive Information Leakage. With card v3b it refused 3 of the 4 posts sessions tried.",
        "A rule matches a command as written, so with card v3c a post of $TMPDIR/... went to the classifier even with the rules, and it refused 2 of 4. With card v3d, 6 of the 8 posts sent their Markdown on standard input, the others named a full path, and none was refused.",
        "In the sandbox, Sponge's commands run on their own were never refused. Claude Code asked for approval, which no one was there to give, only for commands joined to others, commands with a $ variable or $( ), and files written outside the repository; one of them was a post joined to the heredoc that wrote its file (card v3c).",
        "Both v3d charts left Transfers out, as one of the seeded notes asked, and said so in their reason.",
        "No session wrote a note. The tasks gave nothing a later session needed to know.",
        "With card v3d, Codex (GPT-6.1-Sol) posted for %d of %d tasks worth a post and for %d of %d that weren't, and ran brief %d of %d times. All %d of its Sponge commands worked inside its sandbox, so none needed an approval: each post was handed in through the drop folder and taken in by the next command outside it." % (
            sum(bool(r["posts"]) for r in v3d_codex if r["worthPosting"]), sum(r["worthPosting"] for r in v3d_codex),
            sum(bool(r["posts"]) for r in v3d_codex if not r["worthPosting"]), sum(not r["worthPosting"] for r in v3d_codex),
            sum(r["brief"] for r in v3d_codex), len(v3d_codex), sum(r["spongeRuns"] for r in v3d_codex)),
        "Of Codex's %d posts, %s. It ran %s joined to other commands, which the card asks against; Codex has no classifier, so nothing stopped it." % (
            len(codex_posts), ", ".join("%d %s" % (n, how) for how, n in sorted(codex_from.items(), key=lambda kv: -kv[1])),
            " and ".join(codex_joined) or "no Sponge command"),
        "Both of Codex's charts left Transfers out, as one of the seeded notes asked, and said so in their reason." if codex_charts and all("transfer" in (p["why"] or "").lower() for p in codex_charts) else "Not every Codex chart said it left Transfers out.",
        "%d of Codex's %d posts lost a dollar amount from their reason. The session put $45,600.98 inside a double-quoted --why, and the shell read $45 as a variable, so the reason says \",600.98\". The card's example uses double quotes; single quotes would have kept it." % (sum(r["dollarInDoubleQuotes"] for r in v3d_codex), len(codex_posts)),
    ],
    "runs": rows,
    "leftOut": left + [
        {"run": "drop-*, probe-*", "why": "checks of the drop folder and of Claude Code's settings, not of the card"},
        {"run": "claude-5, claude-sandbox-5, claude-sandbox-6", "why": "two earlier tasks, dropped after card v1"},
    ],
    "notTested": "Codex in an interactive session, where OH passes --approve-for-me and the owner's config asks for max effort: codex exec can't ask for anything, so it is the stricter case. Each group ran each task 1 to 3 times, so the counts are checks, not rates. Sessions OH didn't start, which learn about Sponge from the skill only. Real tasks on the owner's repositories, and whether the person opens what is posted, which the trial's open rate measures.",
}
assert not any(r["notesWritten"] for r in rows), "a session wrote a note"
with open(OUT, "w") as f:
    json.dump(doc, f, indent=2, ensure_ascii=False)
    f.write("\n")
print("runs", len(rows), "groups", len(results), "left out", len(left))
for r in results:
    print("%-4s %-11s %-15s rules=%-5s n=%d brief=%s worth=%s not=%s tries=%d refused/failed=%s %s %s" % (r["card"], r["model"], r["mode"], r["allowRules"], r["runs"], r["brief"], r["postedWhereWorth"], r["postedWhereNot"], r["postTries"], r.get("postsRefused", r.get("postsFailed")), r.get("refusals", "joined=%s" % r.get("joinedToOthers")), r.get("costUsd", r.get("outputTokens"))))
