/**
 * Synthetic Claude Code and Codex transcripts. Every address, name and credential here is made up.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rootsIn, type Root } from "../src/roots.ts";
import type { Owner } from "../src/url.ts";

export const OWNER: Owner = { github: ["demo-owner"], sites: ["demo-owner.dev"] };

/** Credentials in the fixture, in the formats the scrubber knows. None may reach the store. */
export const SECRETS = {
  slackToken: "shortSlackSecret1",
  anthropic: "sk-ant-api03-q8Wd2LmN4pR7sT1vX9yZ3aB5cD6eF0gH2jK4mN6pQ8rS",
  github: "ghp_1a2B3c4D5e6F7g8H9i0J1k2L3m4N5o6P7q8R",
  query: "supersecretvalue123",
  password: "hunter2pass",
  bearer: "abcdefghijklmnop1234567890",
  fragment: "fragSecretValue999",
  vercelShare: "VercelShareSecret12345",
  jwtTail: "dBjftJeZ4CVPmB92K27uhbUJU1p1rwW1gFWFOEjXk",
};

export const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 10, 20, 10, minute, second)).toISOString();

/** The fixture's "now": an hour after its first line. Retention measures from here in tests. */
export const FIXTURE_NOW = new Date(Date.UTC(2026, 10, 20, 11, 0, 0));
export const AT_FIXTURE = { now: () => FIXTURE_NOW };

export const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";
export const CODEX_SESSION = "22222222-2222-4222-8222-222222222222";

const line = (value: unknown) => JSON.stringify(value);

export function claudeMain(): string[] {
  const base = { sessionId: CLAUDE_SESSION, cwd: "/work/demo" };
  const user = (uuid: string, minute: number, content: unknown, extra: object = {}) =>
    line({ type: "user", ...base, uuid, timestamp: at(minute), message: { role: "user", content }, ...extra });
  const assistant = (uuid: string, minute: number, content: unknown[], model = "claude-opus-5-5") =>
    line({ type: "assistant", ...base, uuid, timestamp: at(minute), message: { role: "assistant", model, content } });
  return [
    user("u1", 0, "Read https://bun.sh/docs/api/sqlite and tell me how WAL checkpoints work", { origin: { kind: "human" } }),
    assistant("a1", 1, [
      { type: "text", text: "The [Bun SQLite guide](https://bun.sh/docs/api/sqlite) covers it; the checkpoint details are at https://www.sqlite.org/wal.html." },
      { type: "tool_use", id: "t1", name: "WebFetch", input: { url: "https://www.sqlite.org/wal.html", prompt: "How does checkpointing work?" } },
    ]),
    user("u2", 2, [{ type: "tool_result", tool_use_id: "t1", content: "Fetched. See also https://www.sqlite.org/fileformat2.html" }], {
      toolUseResult: {
        bytes: 48213, code: 200, codeText: "OK", durationMs: 412, url: "https://www.sqlite.org/wal.html",
        result: `The page explains checkpoint starvation: a checkpoint cannot finish while readers hold old snapshots open. An example leaks ${SECRETS.github}. See https://www.sqlite.org/fileformat2.html`,
      },
    }),
    line({ type: "ai-title", sessionId: CLAUDE_SESSION, aiTitle: "SQLite WAL checkpoints" }),
    user("u3", 3, "<task-notification><summary>CI finished https://github.com/demo-owner/app/actions/runs/123</summary></task-notification>"),
    user("u4", 4, "<bash-stdout>Listening on http://localhost:5173/</bash-stdout>", { origin: { kind: "human" } }),
    user("u5", 5, "Context for the agent https://meta-context.org/page", { isMeta: true }),
    user("u6", 6, "Summary of earlier work https://summary-only.org/x", { isCompactSummary: true }),
    // A person sends links the noise rules would hide: a preview, their own PR, a local server, credentials.
    user(
      "u7",
      7,
      `Check the preview https://demo-git-main.vercel.app/?_vercel_share=${SECRETS.vercelShare} and my PR https://github.com/demo-owner/app/pull/42, local http://localhost:3000/admin. Webhook https://hooks.slack.com/services/T0AAAAAAA/B0BBBBBBB/${SECRETS.slackToken} key ${SECRETS.anthropic}`,
      { origin: { kind: "human" } },
    ),
    assistant("a2", 8, [{ type: "tool_use", id: "t2", name: "Agent", input: { description: "research", prompt: "Compare with https://duckdb.org/docs/stable/sql/introduction" } }]),
    user(
      "u8",
      9,
      [
        { type: "text", text: `Use https://api.weather-demo.io/v1/forecast?city=oslo&token=${SECRETS.query} and https://deploy:${SECRETS.password}@git.private-demo.io/repo.git` },
        { type: "text", text: `Header: Authorization: Bearer ${SECRETS.bearer}. Callback https://app.demo-auth.io/done#access_token=${SECRETS.fragment}&expires=3600 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${SECRETS.jwtTail}` },
      ],
      { origin: { kind: "human" } },
    ),
    assistant("a3", 10, [{ type: "text", text: `Done. The token ${SECRETS.github} was in the log; I removed it. Docs: https://docs.github.com/en/rest` }]),
    line({ type: "user", ...base, uuid: "u9", timestamp: at(11), promptSource: "sdk", message: { role: "user", content: "Scheduled check of https://status.demo-service.io/" } }),
    assistant("a4", 12, [{ type: "text", text: "Synthetic https://synthetic-model.org/" }], "<synthetic>"),
    user("u10", 13, "Also this talk https://www.youtube.com/watch?v=dQw4w9WgXcQ&utm_source=share about durable storage", { origin: { kind: "human" } }),
    assistant("a5", 14, [{ type: "tool_use", id: "t5", name: "WebSearch", input: { query: "sqlite replication" } }]),
    user("u11", 15, [{ type: "tool_result", tool_use_id: "t5", content: "Web search results for query: sqlite replication" }], {
      toolUseResult: {
        query: "sqlite replication", durationSeconds: 1.1, searchCount: 1,
        results: [{
          tool_use_id: "srvtoolu_01",
          content: [
            { title: "Litestream: streaming replication for SQLite", url: "https://litestream.io/" },
            { title: "SQLite – Bun Docs", url: "https://bun.sh/docs/api/sqlite" },
            { title: "Forecast API with private replication key", url: `https://api.weather-demo.io/v1/forecast?city=oslo&token=${SECRETS.query}` },
          ],
        }],
      },
    }),
    // A fetch that failed says nothing about the page.
    user("u12", 16, [{ type: "tool_result", tool_use_id: "t6", content: "Request failed" }], {
      toolUseResult: { bytes: 0, code: 404, codeText: "Not Found", durationMs: 80, url: "https://duckdb.org/docs/stable/sql/introduction", result: "Not found: missingpageword" },
    }),
  ];
}

export function claudeSubagent(): string[] {
  const base = { sessionId: CLAUDE_SESSION, cwd: "/work/demo", isSidechain: true };
  return [
    line({ type: "user", ...base, uuid: "s1", timestamp: at(8, 10), message: { role: "user", content: "Compare with https://duckdb.org/docs/stable/sql/introduction" } }),
    line({
      type: "assistant", ...base, uuid: "s2", timestamp: at(8, 20),
      message: { role: "assistant", model: "claude-haiku-5-5", content: [
        { type: "text", text: "DuckDB https://duckdb.org/docs/stable/sql/introduction differs; see https://motherduck.com/blog/duckdb-wal" },
        { type: "tool_use", id: "t9", name: "WebFetch", input: { url: "https://motherduck.com/blog/duckdb-wal", prompt: "WAL" } },
      ] },
    }),
  ];
}

function codexMeta(id: string, source: unknown, minute: number): string {
  return line({ timestamp: at(minute), type: "session_meta", payload: { id, cwd: "/work/codex", source, model_provider: "openai" } });
}
const item = (minute: number, value: object) => line({ timestamp: at(minute), type: "event_msg", payload: { type: "item_completed", item: value } });

export function codexHuman(): string[] {
  return [
    codexMeta(CODEX_SESSION, "cli", 20),
    line({ timestamp: at(20), type: "turn_context", payload: { model: "gpt-6.2", cwd: "/work/codex" } }),
    item(21, { id: "i1", type: "UserMessage", content: [{ type: "text", text: "Summarize https://arxiv.org/abs/2401.00001 for me" }] }),
    item(22, { id: "i2", type: "Extension", kind: "web.search", action: { type: "openPage", url: "https://arxiv.org/abs/2401.00001" } }),
    item(23, { id: "i3", type: "AgentMessage", content: [{ type: "Text", text: "It builds on https://openreview.net/forum?id=xyz123 and the thread https://news.ycombinator.com/item?id=1" }] }),
  ];
}

export function codexExec(): string[] {
  return [
    codexMeta("33333333-3333-4333-8333-333333333333", "exec", 30),
    line({ timestamp: at(30), type: "turn_context", payload: { model: "gpt-6.2" } }),
    item(31, { id: "e1", type: "UserMessage", content: [{ type: "text", text: "Nightly: check https://exec-only.org/report" }] }),
  ];
}

export function codexGuardian(): string[] {
  return [
    codexMeta("44444444-4444-4444-8444-444444444444", { subagent: { other: "guardian" } }, 40),
    item(41, { id: "g1", type: "UserMessage", content: [{ type: "text", text: "Review this action https://guardian-only.org/" }] }),
  ];
}

export function codexLegacy(): string[] {
  return [
    codexMeta("55555555-5555-4555-8555-555555555555", "vscode", 50),
    line({ timestamp: at(50), type: "turn_context", payload: { model: "gpt-6.1" } }),
    line({ timestamp: at(51), type: "event_msg", payload: { type: "user_message", message: "Is https://lobste.rs/s/abc123 worth reading?" } }),
    line({ timestamp: at(52), type: "event_msg", payload: { type: "agent_message", message: "Yes; it cites https://www.usenix.org/conference/osdi24" } }),
  ];
}

export interface FixtureFiles {
  [relativePath: string]: string[];
}

export function fixtureFiles(): FixtureFiles {
  return {
    [`claude/projects/-work-demo/${CLAUDE_SESSION}.jsonl`]: claudeMain(),
    [`claude/projects/-work-demo/${CLAUDE_SESSION}/subagents/agent-a1.jsonl`]: claudeSubagent(),
    [`codex/sessions/2026/11/20/rollout-2026-11-20T10-20-00-${CODEX_SESSION}.jsonl`]: codexHuman(),
    "codex/sessions/2026/11/20/rollout-2026-11-20T10-30-00-exec.jsonl": codexExec(),
    "codex/sessions/2026/11/20/rollout-2026-11-20T10-40-00-guardian.jsonl": codexGuardian(),
    "codex/sessions/2026/11/20/rollout-2026-11-20T10-50-00-legacy.jsonl": codexLegacy(),
  };
}

export function tempDir(prefix = "links-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Write the files, each line ending in a newline. Returns the transcript roots. */
export function writeFixture(dir: string, files: FixtureFiles = fixtureFiles()): Root[] {
  for (const [rel, lines] of Object.entries(files)) {
    const path = join(dir, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, lines.map((l) => l + "\n").join(""));
  }
  return roots(dir);
}

export const roots = rootsIn;

/** A repository's folder as Git leaves it, without running git: `.git/config` with these remotes. */
export function gitRepo(dir: string, remotes: Record<string, string> = {}): string {
  mkdirSync(join(dir, ".git"), { recursive: true });
  const sections = Object.entries(remotes).map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`);
  writeFileSync(join(dir, ".git", "config"), `[core]\n\tbare = false\n${sections.join("")}`);
  return dir;
}

/** A worktree of the repository at `main`, as `git worktree add` leaves it. */
export function gitWorktree(main: string, dir: string, name = "wt"): string {
  const gitDir = join(main, ".git", "worktrees", name);
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".git"), `gitdir: ${gitDir}\n`);
  return dir;
}
