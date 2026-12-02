import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SEARCH_ID, formatReport, getSearch, localDate, recordFeedback, recordSearch, report, trialDay, type Who } from "../src/feedback.ts";
import { indexTranscripts } from "../src/indexer.ts";
import { search } from "../src/search.ts";
import { LinksStore } from "../src/store.ts";
import { canonicalize } from "../src/url.ts";
import { AT_FIXTURE, FIXTURE_NOW, OWNER, SECRETS, at, tempDir, writeFixture } from "./fixture.ts";

const dirs: string[] = [];
const fresh = () => {
  const d = tempDir("sponge-feedback-");
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const key = (url: string) => canonicalize(url)!.key;
const later = (days: number) => new Date(FIXTURE_NOW.getTime() + days * 864e5);
const WAL = "https://www.sqlite.org/wal.html";
const BUN = "https://bun.sh/docs/api/sqlite";
const DUCKDB = "https://duckdb.org/docs/stable/sql/introduction";
const AGENT: Who = { kind: "agent", app: "claude-code", session: "session-a" };
const CODEX: Who = { kind: "agent", app: "codex", session: "session-b" };
const PANEL: Who = { kind: "human", app: "panel" };
const SINCE = at(0);

async function fixtureStore(now = FIXTURE_NOW) {
  const dir = fresh();
  const store = new LinksStore(join(dir, "store", "sponge.sqlite"), OWNER, { now: () => now });
  await indexTranscripts(store, { roots: writeFixture(join(dir, "home")) });
  return store;
}

/** Run a search the way the command does and record it. */
function searchAs(store: LinksStore, by: Who, text: string, at?: string) {
  const hits = search(store, { text, limit: 10, until: at });
  const id = recordSearch(store, { by, command: "search", query: text, filters: {}, results: hits.map((h) => h.link.key), at });
  return { id, keys: hits.map((h) => h.link.key) };
}

describe("searches", () => {
  test("keep what they showed under a short id, without credentials in their words", async () => {
    const store = await fixtureStore();
    const { id, keys } = searchAs(store, AGENT, `wal checkpoints ${SECRETS.anthropic}`);
    expect(id).toMatch(SEARCH_ID);
    const s = getSearch(store, id.toUpperCase())!;
    expect(s.results).toEqual(keys);
    expect(s.by).toEqual(AGENT);
    expect(s.query).toStartWith("wal checkpoints");
    expect(s.query).not.toContain(SECRETS.anthropic);
    expect(getSearch(store, "s222222")).toBeNull();
    store.close();
  });
});

describe("feedback", () => {
  test("counts once, however often it is sent, and keeps no credential", async () => {
    const store = await fixtureStore();
    const { id, keys } = searchAs(store, AGENT, "checkpoints");
    const helped = { search: id, verdict: "helped" as const, keys: [keys[0]!], note: `worked, token ${SECRETS.github}`, by: AGENT };
    const first = recordFeedback(store, helped);
    expect(first.added).toBeTrue();
    expect(recordFeedback(store, helped)).toEqual({ ...first, added: false });
    const row = store.db.query("SELECT * FROM feedback").get() as { note: string };
    expect(row.note).not.toContain(SECRETS.github);
    expect(store.stats().feedback).toBe(1);
    // A different caller saying the same thing is new feedback.
    expect(recordFeedback(store, { ...helped, by: CODEX }).added).toBeTrue();
    const found = recordFeedback(store, { search: id, verdict: "missed", found: `https://example.org/doc?token=${SECRETS.query}`, by: AGENT });
    expect((store.db.query("SELECT found FROM feedback WHERE id = ?").get(found.id) as { found: string }).found).not.toContain(SECRETS.query);
    expect(() => recordFeedback(store, { search: id, verdict: "missed", found: "javascript:alert(1)", by: AGENT })).toThrow("Not a web address");
    store.close();
  });

  test("a miss is placed when it is reported: not in Sponge yet, or in Sponge and where the search put it", async () => {
    const store = await fixtureStore();
    // Before minute 8 nobody had mentioned DuckDB.
    const early = searchAs(store, AGENT, "duckdb", at(5));
    expect(recordFeedback(store, { search: early.id, verdict: "missed", found: DUCKDB, by: AGENT })).toMatchObject({ where: "not in Sponge yet", rank: null });
    // Never seen at all.
    const never = searchAs(store, AGENT, "postgres vacuum");
    expect(recordFeedback(store, { search: never.id, verdict: "missed", found: "https://www.postgresql.org/docs/current/sql-vacuum.html", by: AGENT })).toMatchObject({ where: "not in Sponge yet" });
    // In Sponge and among the results, but the agent did not see it as the answer.
    const shown = searchAs(store, AGENT, "checkpoint");
    expect(shown.keys).toEqual([key(BUN), key(WAL)]);
    expect(recordFeedback(store, { search: shown.id, verdict: "missed", found: WAL, by: AGENT })).toMatchObject({ where: "in Sponge", rank: 2 });
    // In Sponge, below what was shown: the same search, run as of its time, ranks it.
    const short = recordSearch(store, { by: AGENT, command: "search", query: "checkpoint", filters: {}, results: [key(BUN)] });
    expect(recordFeedback(store, { search: short, verdict: "missed", found: WAL, by: AGENT })).toMatchObject({ where: "in Sponge", rank: 2 });
    // In Sponge, but outside what a filtered search can show.
    const hits = search(store, { text: "checkpoints", kinds: ["video"] });
    const video = recordSearch(store, { by: AGENT, command: "search", query: "checkpoints", filters: { kinds: ["video"] }, results: hits.map((h) => h.link.key) });
    expect(recordFeedback(store, { search: video, verdict: "missed", found: WAL, by: AGENT })).toMatchObject({ where: "in Sponge", rank: null });
    store.close();
  });
});

describe("the report", () => {
  test("counts finds, misses and opens, and says where misses were", async () => {
    const store = await fixtureStore();
    const a = searchAs(store, AGENT, "checkpoints");
    recordFeedback(store, { search: a.id, verdict: "helped", keys: [a.keys[0]!], by: AGENT });
    const b = searchAs(store, CODEX, "bun sqlite guide", at(50));
    recordFeedback(store, { search: b.id, verdict: "missed", found: WAL, note: "wanted the WAL page", by: CODEX });
    const c = searchAs(store, AGENT, "postgres vacuum", at(55));
    recordFeedback(store, { search: c.id, verdict: "missed", found: "https://www.postgresql.org/docs/current/sql-vacuum.html", by: AGENT });
    searchAs(store, AGENT, "nobody judges this one");
    // A person searched the panel and opened two results: one find.
    const p = recordSearch(store, { by: PANEL, command: "page", query: "bun", filters: { view: "all" }, results: [key(BUN), key(WAL)] });
    recordFeedback(store, { search: p, verdict: "opened", keys: [key(BUN)], by: PANEL });
    recordFeedback(store, { search: p, verdict: "opened", keys: [key(WAL)], by: PANEL });
    // And opened one from the reading list without searching: read, not found.
    recordFeedback(store, { verdict: "opened", keys: [key(BUN)], by: PANEL });
    recordFeedback(store, { verdict: "note", note: "the panel is handy", by: AGENT });
    recordFeedback(store, { search: a.id, verdict: "note", noise: [a.keys.at(-1)!], by: AGENT });

    const r = report(store, { since: SINCE, trialStart: "2026-11-20" });
    expect(r.trial).toEqual({ start: "2026-11-20", day: 1, days: 14 });
    expect(r.agents).toEqual({ searches: 4, sessions: 2, judged: 3, helped: 1, helpedFirst: 1, missed: 2, notInSponge: 1, inSponge: 1 });
    expect(r.people).toMatchObject({ searches: 1, opened: 3, openedFromSearch: 1, openedFromList: 1, helped: 0, missed: 0 });
    expect(r.finds).toBe(2);
    expect(r.bytes).toBeGreaterThan(0);
    expect(r.misses.map((m) => [m.by, m.where])).toEqual([
      ["Claude Code", "not in Sponge yet"],
      ["Codex", "in Sponge"],
    ]);
    expect(r.notes.map((n) => n.note)).toEqual(["the panel is handy"]);
    expect(r.noise).toHaveLength(1);

    const text = formatReport(r);
    expect(text).toContain("day 1 of the 14-day trial");
    expect(text).toContain("Agents searched 4 times in 2 sessions and said how 3 of those went.");
    expect(text).toContain("- 1 found what they needed, 1 as the first result.");
    expect(text).toContain("- 2 didn't: 1 wasn't in Board yet, 1 was in Board but not shown first.");
    expect(text).toContain("You opened a result after 1 search in the panel, opened 1 link from the lists without searching.");
    expect(text).toContain("Finds: 2 (the trial needs 5).");
    expect(text).toContain("“bun sqlite guide” → https://www.sqlite.org/wal.html (in Board");
    expect(text).toContain("“wanted the WAL page”");
    store.close();
  });

  test("a search that ends in a find is not also a miss", async () => {
    const store = await fixtureStore();
    const a = searchAs(store, AGENT, "checkpoints");
    recordFeedback(store, { search: a.id, verdict: "missed", by: AGENT });
    recordFeedback(store, { search: a.id, verdict: "helped", keys: [a.keys[1]!], by: AGENT });
    const r = report(store, { since: SINCE });
    expect(r.agents).toMatchObject({ helped: 1, helpedFirst: 0, missed: 0 });
    expect(r.trial).toBeNull();
    expect(formatReport(r)).toStartWith("Board since Nov 20.");
    store.close();
  });
});

describe("keeping searches", () => {
  test("judged searches and all feedback stay; the rest leave with the research window", async () => {
    const store = await fixtureStore();
    const judged = searchAs(store, AGENT, "checkpoints");
    recordFeedback(store, { search: judged.id, verdict: "helped", keys: [judged.keys[0]!], by: AGENT });
    const unjudged = searchAs(store, AGENT, "duckdb");
    expect(store.prune({ now: later(29) }).searches).toBe(0);
    const dry = store.prune({ now: later(31), dryRun: true });
    expect(dry.searches).toBe(1);
    expect(getSearch(store, unjudged.id)).not.toBeNull();
    expect(store.prune({ now: later(31) })).toEqual(dry);
    expect(getSearch(store, unjudged.id)).toBeNull();
    expect(getSearch(store, judged.id)).not.toBeNull();
    expect(store.stats().feedback).toBe(1);
    store.close();
  });

  test("export and import carry them, and importing twice adds nothing", async () => {
    const a = await fixtureStore();
    const s = searchAs(a, AGENT, "checkpoints");
    recordFeedback(a, { search: s.id, verdict: "missed", found: WAL, by: AGENT });
    const lines = [...a.exportLines()];
    const b = new LinksStore(join(fresh(), "b", "sponge.sqlite"), OWNER, AT_FIXTURE);
    b.importLines(lines);
    b.importLines(lines);
    expect(b.stats()).toMatchObject({ searches: 1, feedback: 1 });
    expect(b.db.query("SELECT * FROM feedback").all()).toEqual(a.db.query("SELECT * FROM feedback").all());
    expect(getSearch(b, s.id)).toEqual(getSearch(a, s.id));
    a.close();
    b.close();
  });
});

describe("the command", () => {
  const dir = fresh();
  const env = (agent: boolean): Record<string, string> => ({
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: join(dir, "home"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    // The trial start below is a UTC date, so the command counts days in UTC too.
    TZ: "UTC",
    OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"),
    OH_SPONGE_CONFIG: join(dir, "sponge.json"),
    OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"),
    OH_SPONGE_DROP: join(dir, "drop"),
    ...(agent ? { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cli-session" } : {}),
  });
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  mkdirSync(join(dir, "home"), { recursive: true });
  writeFileSync(join(dir, "sponge.json"), JSON.stringify({ owner: OWNER, trial: { start: new Date().toISOString().slice(0, 10) } }));
  const run = (agent: boolean, ...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...args], { env: env(agent) });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("prints a search id, takes feedback by result number, and reports it", () => {
    expect(run(false, "add", "https://example.org/notes/wal-guide", "--title", "WAL guide", "--note", "how checkpoints work").code).toBe(0);
    expect(run(false, "add", "https://example.org/blog/fts5-ranking", "--note", "bm25 ranking in FTS5").code).toBe(0);

    const found = run(true, "search", "checkpoints", "--no-index");
    expect(found.code).toBe(0);
    const id = /Search (s\w{6})\. Once you know, say how it went: `oh-board feedback \1 N`/.exec(found.out)?.[1];
    expect(id).toMatch(SEARCH_ID);
    expect(run(true, "feedback", id!, "1").out).toBe("Recorded: result 1 was what you needed.\n");
    expect(run(true, "feedback", id!, "1").out).toBe("Already recorded: result 1 was what you needed.\n");
    const wrong = run(true, "feedback", id!, "7");
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain(`Search ${id} showed 1 result; 7 is not one of them.`);
    expect(run(true, "feedback", id!, "1", "none").err).toContain("not both");
    expect(run(true, "feedback", "s222222", "1").err).toContain("No search s222222");
    expect(run(true, "feedback", "1").err).toContain("need the search id first");

    const missing = run(true, "search", "vacuum", "--no-index");
    expect(missing.out).toContain("No links match “vacuum”");
    const missId = /Search (s\w{6})\. If you find it elsewhere/.exec(missing.out)?.[1];
    expect(run(true, "feedback", missId!, "none", "--found", "https://www.postgresql.org/docs/current/sql-vacuum.html").out).toBe(
      "Recorded: none of the results was what you needed; it was https://www.postgresql.org/docs/current/sql-vacuum.html. Board hadn't seen it before your search.\n",
    );

    const json = JSON.parse(run(true, "search", "fts5", "--no-index", "--json").out);
    expect(json.search).toMatch(SEARCH_ID);
    expect(json.hits.map((h: { url: string }) => h.url)).toEqual(["https://example.org/blog/fts5-ranking"]);

    expect(run(false, "feedback", "--note", "the reading list is handy").out).toBe("Recorded: your note.\n");

    const r = JSON.parse(run(false, "report", "--json").out);
    expect(r.trial.day).toBe(1);
    expect(r.agents).toMatchObject({ searches: 3, sessions: 1, judged: 2, helped: 1, helpedFirst: 1, missed: 1, notInSponge: 1 });
    expect(r.people.saved).toBe(2);
    expect(r.finds).toBe(1);
    const text = run(false, "report").out;
    expect(text).toContain("Finds: 1 (the trial needs 5).");
    expect(text).toContain("“the reading list is handy”");
    expect(text).toContain("“vacuum” → https://www.postgresql.org/docs/current/sql-vacuum.html (not in Board yet)");
  }, 30_000);
});

describe("trial days", () => {
  test("count calendar days here, from day 1", () => {
    // Built from local parts, so this holds in any time zone.
    expect(trialDay("2026-11-30", new Date(2026, 10, 30, 0, 5))).toBe(1);
    // An evening here is already the next day in UTC for anyone west of it.
    expect(trialDay("2026-11-30", new Date(2026, 10, 30, 23, 55))).toBe(1);
    expect(trialDay("2026-11-30", new Date(2026, 11, 1, 0, 5))).toBe(2);
    // Across a night the clocks went back (a 25-hour day). bun test runs in UTC, so ask a zone that has one.
    const zoned = Bun.spawnSync(
      [process.execPath, "-e", `import { trialDay } from ${JSON.stringify(join(import.meta.dir, "..", "src", "feedback.ts"))}; console.log(trialDay("2026-10-31", new Date(2026, 10, 2, 12)), new Date(2026, 10, 2).getTimezoneOffset() - new Date(2026, 9, 31).getTimezoneOffset())`],
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TZ: "America/Los_Angeles" } },
    );
    expect(zoned.stdout.toString()).toBe("3 60\n");
    expect(trialDay("2026-11-30", new Date(2026, 10, 29, 12))).toBe(0);
    expect(localDate(new Date(2026, 10, 30, 23, 55))).toBe("2026-11-30");
  });
});
