/**
 * Write made-up Claude Code and Codex transcripts for demos, screenshots and agent evals.
 * No line comes from a real session; the people are "you" and the agents. Times are relative to
 * `now`, so "last week" stays last week.
 *
 *   bun scripts/demo-transcripts.ts DIR     then  OH_SPONGE_TRANSCRIPTS=DIR OH_SPONGE_DB=… oh-sponge index
 *
 * The layout is DIR/claude/projects and DIR/codex/sessions (see OH_SPONGE_TRANSCRIPTS in roots.ts).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const DEMO_OWNER = { github: ["demo-owner"], sites: ["demo-owner.dev"] };

type Turn =
  | { human: string }
  | { agent: string }
  | { fetch: string; prompt: string }
  | { subagent: { brief: string; fetches: [string, string][]; reply: string } }
  | { automation: string };

interface Session {
  id: string;
  daysAgo: number;
  project: string;
  title: string;
  app: "claude" | "codex";
  turns: Turn[];
}

/** The sessions, oldest first. The skill eval (docs/evidence/skill-eval.json) relies on these addresses. */
export const SESSIONS: Session[] = [
  { id: "d0000001-0000-4000-8000-000000000001", daysAgo: 25, project: "db-notes", title: "Database talks", app: "claude", turns: [
    { human: "Bookmark https://www.youtube.com/watch?v=Qd3kT9mWv2s for me, the talk on building a database in Rust" },
    { agent: "Noted. It pairs well with the storage chapter of https://rust-lang.github.io/async-book/ if you get to async I/O." },
  ] },
  { id: "d0000002-0000-4000-8000-000000000002", daysAgo: 21, project: "notes-app", title: "Local-first sync design", app: "claude", turns: [
    { human: "Watch this before we pick a sync design: https://www.youtube.com/watch?v=Kp7wZ2rN4xA, the talk on CRDTs for local-first apps" },
    { fetch: "https://en.wikipedia.org/wiki/Conflict-free_replicated_data_type", prompt: "Which CRDT types exist?" },
    { agent: "The talk argues for CRDTs over a central server. The essay https://www.inkandswitch.com/local-first/ sets out the seven ideals, and https://automerge.org/docs/hello/ is the quickest way to try one." },
  ] },
  { id: "d0000003-0000-4000-8000-000000000003", daysAgo: 16, project: "search", title: "Learned indexes", app: "codex", turns: [
    { human: "Summarize https://arxiv.org/abs/1712.01208 for me, the learned index structures paper" },
    { fetch: "https://arxiv.org/abs/1712.01208", prompt: "" },
    { agent: "It replaces B-tree lookups with small models that predict where a key sits. A follow-up that handles inserts is https://arxiv.org/abs/1905.08898." },
  ] },
  { id: "d0000004-0000-4000-8000-000000000004", daysAgo: 10, project: "app", title: "SQLite WAL tuning", app: "claude", turns: [
    { human: "Our writes stall during checkpoints. Read https://www.sqlite.org/wal.html and https://bun.sh/docs/api/sqlite and tell me why" },
    { fetch: "https://www.sqlite.org/pragma.html#pragma_wal_autocheckpoint", prompt: "What is the wal_autocheckpoint default?" },
    { agent: "It is checkpoint starvation: long readers keep the WAL from resetting, see https://www.sqlite.org/wal.html#ckpt. I opened https://github.com/demo-owner/app/pull/214 to close readers sooner." },
    { automation: "<task-notification><summary>CI passed https://github.com/demo-owner/app/actions/runs/8812345</summary></task-notification>" },
  ] },
  { id: "d0000005-0000-4000-8000-000000000005", daysAgo: 6, project: "site", title: "Landing page speed", app: "claude", turns: [
    { human: "The preview https://demo-owner-git-landing.vercel.app/ is slow. Keep https://web.dev/articles/optimize-lcp on my reading list, I need it for the landing page" },
    { agent: "The hero image is the LCP element. I preloaded it in https://github.com/demo-owner/site/pull/37; https://developer.mozilla.org/en-US/docs/Web/HTML/Attributes/rel/preload explains the attribute." },
  ] },
  { id: "d0000006-0000-4000-8000-000000000006", daysAgo: 3, project: "app", title: "Lock held after cancel", app: "claude", turns: [
    { human: "Why does dropping the future leave the lock held? We use tokio." },
    { subagent: {
      brief: "Research cancellation safety in tokio and how dropped futures release locks.",
      fetches: [["https://docs.rs/tokio/latest/tokio/macro.select.html", "What does cancellation safety mean?"], ["https://tokio.rs/tokio/tutorial/select", "How does select! cancel branches?"]],
      reply: "select! drops the losing branches at their await points; a guard held across an await is released only when the future is dropped. https://docs.rs/tokio/latest/tokio/sync/struct.Mutex.html covers the guard.",
    } },
    { agent: "Dropping cancels the future at its await point, so the guard lives until the drop runs. The cancellation safety notes in https://docs.rs/tokio/latest/tokio/macro.select.html#cancellation-safety explain which calls are safe to race." },
  ] },
  { id: "d0000007-0000-4000-8000-000000000007", daysAgo: 1, project: "status", title: "Nightly status", app: "codex", turns: [
    { automation: "Nightly: check https://status.example-cdn.com/ and report incidents" },
  ] },
  { id: "d0000008-0000-4000-8000-000000000008", daysAgo: 1, project: "notes-app", title: "Sync engine comparison", app: "claude", turns: [
    { human: "Here's a good post on sync engines: https://www.figma.com/blog/how-figmas-multiplayer-technology-works/ compare it with what we planned" },
    { agent: "Their server decides every conflict, unlike the CRDTs we picked; https://crdt.tech/ lists the libraries if we want a comparison." },
  ] },
];

const DAY = 864e5;

function claudeLines(s: Session, now: number): Record<string, string[]> {
  const cwd = `/Users/demo/src/${s.project}`;
  const base = { sessionId: s.id, cwd };
  const start = now - s.daysAgo * DAY;
  let minute = 0;
  const at = () => new Date(start + minute++ * 60_000).toISOString();
  const main: string[] = [];
  const side: string[] = [];
  let n = 0;
  const uuid = () => `${s.id.slice(0, 8)}-${String(++n).padStart(4, "0")}`;
  for (const t of s.turns) {
    if ("human" in t) main.push(JSON.stringify({ type: "user", ...base, uuid: uuid(), timestamp: at(), message: { role: "user", content: t.human }, origin: { kind: "human" } }));
    else if ("automation" in t) main.push(JSON.stringify({ type: "user", ...base, uuid: uuid(), timestamp: at(), message: { role: "user", content: t.automation } }));
    else if ("agent" in t) main.push(JSON.stringify({ type: "assistant", ...base, uuid: uuid(), timestamp: at(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: t.agent }] } }));
    else if ("fetch" in t)
      main.push(JSON.stringify({ type: "assistant", ...base, uuid: uuid(), timestamp: at(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: `t${n}`, name: "WebFetch", input: { url: t.fetch, prompt: t.prompt } }] } }));
    else {
      const sub = t.subagent;
      main.push(JSON.stringify({ type: "assistant", ...base, uuid: uuid(), timestamp: at(), message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id: `t${n}`, name: "Agent", input: { description: "research", prompt: sub.brief } }] } }));
      const sideBase = { ...base, isSidechain: true };
      side.push(JSON.stringify({ type: "user", ...sideBase, uuid: uuid(), timestamp: at(), message: { role: "user", content: sub.brief } }));
      for (const [url, prompt] of sub.fetches)
        side.push(JSON.stringify({ type: "assistant", ...sideBase, uuid: uuid(), timestamp: at(), message: { role: "assistant", model: "claude-haiku-5-5", content: [{ type: "tool_use", id: `t${n}`, name: "WebFetch", input: { url, prompt } }] } }));
      side.push(JSON.stringify({ type: "assistant", ...sideBase, uuid: uuid(), timestamp: at(), message: { role: "assistant", model: "claude-haiku-5-5", content: [{ type: "text", text: sub.reply }] } }));
    }
  }
  main.push(JSON.stringify({ type: "ai-title", sessionId: s.id, aiTitle: s.title }));
  const folder = `claude/projects/${cwd.replace(/\//g, "-")}`;
  return { [`${folder}/${s.id}.jsonl`]: main, ...(side.length ? { [`${folder}/${s.id}/subagents/agent-${s.id.slice(0, 8)}.jsonl`]: side } : {}) };
}

function codexLines(s: Session, now: number): Record<string, string[]> {
  const start = now - s.daysAgo * DAY;
  let minute = 0;
  const at = () => new Date(start + minute++ * 60_000).toISOString();
  const automated = s.turns.every((t) => "automation" in t);
  const lines = [
    JSON.stringify({ timestamp: at(), type: "session_meta", payload: { id: s.id, cwd: `/Users/demo/src/${s.project}`, source: automated ? "exec" : "cli", model_provider: "openai" } }),
    JSON.stringify({ timestamp: at(), type: "turn_context", payload: { model: "gpt-6.2" } }),
  ];
  let n = 0;
  const item = (value: object) => JSON.stringify({ timestamp: at(), type: "event_msg", payload: { type: "item_completed", item: { id: `i${++n}`, ...value } } });
  for (const t of s.turns) {
    if ("human" in t) lines.push(item({ type: "UserMessage", content: [{ type: "text", text: t.human }] }));
    else if ("automation" in t) lines.push(item({ type: "UserMessage", content: [{ type: "text", text: t.automation }] }));
    else if ("agent" in t) lines.push(item({ type: "AgentMessage", content: [{ type: "Text", text: t.agent }] }));
    else if ("fetch" in t) lines.push(item({ type: "Extension", kind: "web.search", action: { type: "openPage", url: t.fetch } }));
  }
  const d = new Date(start).toISOString().slice(0, 19).replace(/:/g, "-");
  return { [`codex/sessions/${d.slice(0, 4)}/${d.slice(5, 7)}/${d.slice(8, 10)}/rollout-${d}-${s.id}.jsonl`]: lines };
}

/** Write every demo session under `dir`. Returns the files written. */
export function writeDemo(dir: string, now = Date.now()): string[] {
  const written: string[] = [];
  for (const s of SESSIONS)
    for (const [rel, lines] of Object.entries(s.app === "claude" ? claudeLines(s, now) : codexLines(s, now))) {
      const path = join(dir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, lines.map((l) => l + "\n").join(""));
      written.push(path);
    }
  return written;
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: bun scripts/demo-transcripts.ts DIR");
  console.log(`Wrote ${writeDemo(dir).length} transcripts to ${dir}`);
}
