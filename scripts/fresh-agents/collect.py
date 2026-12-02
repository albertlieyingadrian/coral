"""One row per fresh-session run: card, model, mode, allow rules, task, what the store holds after, denials, cost.

    python3 -I collect.py ROOT > ROOT/runs-summary.json

ROOT holds the runs/ and runs-invalid/ folders run-one.sh writes."""
import json, os, re, sys
root = sys.argv[1]
rows = []
for base in ("runs", "runs-invalid"):
    d = os.path.join(root, base)
    if not os.path.isdir(d):
        continue
    for name in sorted(os.listdir(d)):
        r = os.path.join(d, name)
        log = os.path.join(r, "session.jsonl")
        if not os.path.isfile(log) or name.startswith("probe"):
            continue
        m = re.match(r"(?:(v\d\w?)-)?(?:drop-)?(claude|opus|codex)(-sandbox)?-(\d)([a-z])?(-noallow)?$", name)
        if not m:
            rows.append({"run": f"{base}/{name}", "unparsed": True}); continue
        card, who, sandbox, task, _, noallow = m.groups()
        row = {"run": f"{base}/{name}", "card": card or "v1", "task": int(task), "sandbox": bool(sandbox),
               "allow": os.path.isfile(os.path.join(r, "allow.json")), "model": None, "mode": None,
               "denials": 0, "deniedSponge": 0, "cost": None, "turns": None, "brief": False, "posts": None, "notesAfter": None,
               "result": None}
        for line in open(log, errors="replace"):
            try: e = json.loads(line)
            except ValueError: continue
            if e.get("type") == "system" and e.get("subtype") == "init":
                row["model"] = e.get("model"); row["mode"] = e.get("permissionMode")
            if e.get("type") == "assistant":
                for c in e["message"].get("content", []):
                    if c.get("type") == "tool_use" and c.get("name") == "Bash" and re.search(r"oh-sponge'? brief|\$OH_SPONGE\"? brief", c["input"].get("command", "")):
                        row["brief"] = True
            if e.get("type") == "result":
                den = e.get("permission_denials") or []
                row["denials"] = len(den)
                row["deniedSponge"] = sum(1 for x in den if "sponge" in json.dumps(x.get("tool_input", {})).lower())
                row["cost"] = e.get("total_cost_usd"); row["turns"] = e.get("num_turns"); row["result"] = e.get("subtype")
            if e.get("type") == "item.completed" and (e.get("item") or {}).get("type") == "command_execution":
                if re.search(r"oh-sponge'? brief|OH_SPONGE\"? brief", e["item"].get("command", "")): row["brief"] = True
            if e.get("type") == "thread.started": row["model"] = row["model"] or "codex"
        try:
            p = json.load(open(os.path.join(r, "after-posts.json"))); p = p if isinstance(p, list) else p.get("posts", [])
            row["posts"] = [{"kind": x.get("kind"), "title": x.get("title"), "why": x.get("why")} for x in p]
        except (OSError, ValueError): pass
        try:
            n = json.load(open(os.path.join(r, "after-notes.json"))); n = n if isinstance(n, list) else n.get("posts", n.get("notes", []))
            row["notesAfter"] = len(n)
        except (OSError, ValueError): pass
        rows.append(row)
json.dump(rows, sys.stdout, indent=1)
