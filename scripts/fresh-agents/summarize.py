"""What one fresh session did: its commands, Sponge calls, denials and final answer."""
import json, sys, re
path = sys.argv[1]
prov = "codex" if re.search(r"(^|[/-])codex-\d+[a-z]?/", path) else "claude"
cmds, final, meta = [], "", {}
for line in open(path, errors="replace"):
    try: e = json.loads(line)
    except Exception: continue
    if prov == "claude":
        if e.get("type") == "assistant":
            for c in e.get("message", {}).get("content", []):
                if c.get("type") == "tool_use":
                    i = c.get("input", {})
                    cmds.append(f'{c.get("name")}: {i.get("command") or i.get("file_path") or json.dumps(i)[:120]}')
        if e.get("type") == "result":
            final = str(e.get("result"))
            meta = {k: e.get(k) for k in ("subtype", "is_error", "num_turns", "total_cost_usd")}
            meta["denials"] = [d.get("tool_name") + ": " + json.dumps(d.get("tool_input"))[:160] for d in e.get("permission_denials") or []]
    else:
        item = e.get("item") or {}
        if e.get("type") == "item.completed" and item.get("type") == "command_execution":
            cmds.append(f'exec (exit {item.get("exit_code")}): {item.get("command")}')
        if e.get("type") == "item.completed" and item.get("type") == "agent_message":
            final = item.get("text", "")
        if e.get("type") == "item.completed" and item.get("type") == "file_change":
            cmds.append("file_change: " + ", ".join(ch.get("path", "").split("/repo/")[-1] for ch in item.get("changes", [])))
        if e.get("type") == "turn.completed":
            meta["usage"] = e.get("usage")
        if e.get("type") in ("turn.failed", "error"):
            meta["error"] = json.dumps(e)[:300]
sponge = [c for c in cmds if "OH_SPONGE" in c or "oh-sponge" in c]
opened = [c for c in cmds if re.search(r"(^|[;&|]\s*|\s)open\s", c.split(": ",1)[-1])]
print("meta:", json.dumps(meta)[:400])
print(f"commands: {len(cmds)}, sponge calls: {len(sponge)}")
for c in sponge: print("  sponge:", re.sub(r"\s+", " ", c)[:300])
for c in opened: print("  open:", re.sub(r"\s+", " ", c)[:200])
print("final:", re.sub(r"\s+", " ", final)[:700])
