import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { indexTranscripts } from "../src/indexer.ts";
import { DEFAULT_RETENTION, parseRetention } from "../src/retention.ts";
import { list, search } from "../src/search.ts";
import { LinksStore } from "../src/store.ts";
import { canonicalize } from "../src/url.ts";
import { AT_FIXTURE, FIXTURE_NOW, OWNER, roots, tempDir, writeFixture } from "./fixture.ts";

const dirs: string[] = [];
const fresh = () => {
  const d = tempDir("links-retention-");
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const key = (url: string) => canonicalize(url)!.key;
const later = (days: number) => new Date(FIXTURE_NOW.getTime() + days * 864e5);

const PR = "https://github.com/demo-owner/app/pull/42";
const CI = "https://github.com/demo-owner/app/actions/runs/123";
const WAL = "https://www.sqlite.org/wal.html";
const BUN = "https://bun.sh/docs/api/sqlite";
const DUCKDB = "https://duckdb.org/docs/stable/sql/introduction";

async function storeAt(now: Date, name = "store") {
  const dir = fresh();
  const store = new LinksStore(join(dir, name, "sponge.sqlite"), OWNER, { now: () => now });
  const home = join(dir, "home");
  await indexTranscripts(store, { roots: writeFixture(home) });
  return { store, home };
}

/** The rows a store keeps, without the parts that differ by device or by when it ran. */
function rows(store: LinksStore) {
  return {
    sightings: store.db.query("SELECT id, key, at, relation, by_json, tier FROM sightings ORDER BY id").all(),
    links: store.db.query("SELECT * FROM links ORDER BY key").all(),
    fts: ["checkpoint details", "duckdb", "bun", "summarize arxiv", "durable storage"].map((text) => search(store, { text, limit: 50, textOnly: true }).map((h) => [h.link.key, Math.round((h.score ?? 0) * 1e6)])),
    // Every word the search index holds, in how many rows and how often: equal only when deleting
    // took out exactly what was added.
    words: (() => {
      store.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.words USING fts5vocab(main, sightings_fts, row)");
      return store.db.query("SELECT term, doc, cnt FROM temp.words ORDER BY term").all();
    })(),
  };
}

const tiersOf = (store: LinksStore, url: string) =>
  (store.db.query("SELECT relation, by_kind, tier FROM sightings WHERE key = ? ORDER BY at, id").all(key(url)) as { relation: string; by_kind: string; tier: string }[]).map((r) => `${r.by_kind}:${r.relation}:${r.tier}`).sort();

describe("each sighting's tier comes from the sighting alone", () => {
  test("what people send and what agents send them is kept; own work is work; agents' research is research", async () => {
    const { store } = await storeAt(FIXTURE_NOW);
    expect(tiersOf(store, BUN)).toEqual(["agent:sent:keep", "human:sent:keep"]);
    expect(tiersOf(store, WAL)).toEqual(["agent:sent:keep", "agent:visited:research"]);
    expect(tiersOf(store, PR)).toEqual(["human:sent:work"]); // a person sent it, but it is their own work
    expect(tiersOf(store, CI)).toEqual(["automation:sent:work"]);
    expect(new Set(tiersOf(store, DUCKDB))).toEqual(new Set(["agent:mentioned:research"]));
    expect(tiersOf(store, "https://arxiv.org/abs/2401.00001")).toEqual(["agent:visited:research", "human:sent:keep"]);
    expect(tiersOf(store, "https://exec-only.org/report")).toEqual(["automation:sent:research"]);
    store.close();
  });

  test("settings: missing or nonsense values keep the defaults", () => {
    expect(parseRetention({ workDays: 7, researchDays: "x" })).toEqual({ ...DEFAULT_RETENTION, workDays: 7 });
    expect(parseRetention({ workDays: -1, researchDays: Infinity })).toEqual(DEFAULT_RETENTION);
    expect(parseRetention(undefined)).toEqual(DEFAULT_RETENTION);
  });
});

describe("pruning", () => {
  test("after two weeks own work and other noise are gone, even what a person sent; the reading list keeps the rest", async () => {
    const { store } = await storeAt(FIXTURE_NOW);
    const reading = () => list(store, { view: "reading", limit: 100 }).map((h) => h.link.key);
    const work = () => list(store, { view: "work", limit: 100 }).map((h) => h.link.key);
    expect(work()).toContain(key(PR));
    expect(store.keptUntil(key(PR))).toBe(new Date(Date.parse("2026-11-20T10:07:00.000Z") + 14 * 864e5).toISOString());
    expect(store.keptUntil(key(BUN))).toBeNull();

    expect(store.prune({ now: later(15), dryRun: true })).toEqual(store.prune({ now: later(15), dryRun: true }));
    const dry = store.prune({ now: later(15), dryRun: true });
    expect(store.resolve(PR)).not.toBeNull(); // a dry run changes nothing
    const r = store.prune({ now: later(15) });
    expect(r).toEqual(dry);
    expect(r.sightings).toBeGreaterThan(0);
    for (const gone of [PR, CI, "http://localhost:3000/admin"]) expect(store.resolve(gone)).toBeNull();
    expect(work()).not.toContain(key(PR));
    expect(reading()).toEqual(expect.arrayContaining([key(BUN), key("https://arxiv.org/abs/2401.00001"), key("https://www.youtube.com/watch?v=dQw4w9WgXcQ")]));
    expect(store.resolve(DUCKDB)).not.toBeNull(); // research lasts 30 days
    expect(store.prune({ now: later(15) })).toEqual({ sightings: 0, links: 0, searches: 0, posts: 0, postFiles: 0, postBytes: 0, uses: 0 }); // pruning twice is pruning once
    // The search index was merged, so the pruned rows' words are gone from disk too.
    expect(store.db.query("SELECT value FROM meta WHERE name = 'compacted_at'").get()).toEqual({ value: later(15).toISOString() });
    store.close();
  });

  test("after 30 days agents' research is gone; what was sent to a person stays, found by its own words", async () => {
    const { store } = await storeAt(FIXTURE_NOW);
    store.prune({ now: later(31) });
    for (const gone of [DUCKDB, "https://motherduck.com/blog/duckdb-wal", "https://exec-only.org/report"]) expect(store.resolve(gone)).toBeNull();
    expect(search(store, { text: "duckdb" })).toEqual([]);
    const wal = store.resolve(WAL)!;
    expect(wal.visited).toBe(0); // the agent's fetch was research
    expect(wal.agent_sent).toBe(1); // its message to the person was not
    expect(search(store, { text: "checkpoint details" }).map((h) => h.link.key)).toEqual([key(BUN), key(WAL)]); // the one a person sent first
    expect(store.resolve(BUN)!.title).toBe("Bun SQLite guide");
    store.close();
  });

  test("saving keeps own work past two weeks", async () => {
    const { store } = await storeAt(FIXTURE_NOW);
    store.save({ url: PR, by: { kind: "human" }, source: "test", note: "the migration PR" });
    expect(store.keptUntil(key(PR))).toBeNull();
    store.prune({ now: later(400) });
    const pr = store.resolve(PR)!;
    expect(pr.sightings).toBe(1);
    expect(pr.saved).toBe(1);
    store.close();
  });
});

describe("rebuilding, reading again and merging keep the same rows", () => {
  test("a store built late equals one built early and pruned, and reading again brings nothing back", async () => {
    const late = await storeAt(later(31), "late");
    const early = await storeAt(FIXTURE_NOW, "early");
    const unpruned = [...early.store.exportLines()];
    early.store.prune({ now: later(31) });
    expect(rows(late.store)).toEqual(rows(early.store));

    // Read every transcript again from the start: no sighting returns.
    late.store.db.exec("DELETE FROM files");
    await indexTranscripts(late.store, { roots: roots(late.home) });
    expect(rows(late.store).sightings).toEqual(rows(early.store).sightings);
    late.store.prune();
    expect(rows(late.store)).toEqual(rows(early.store));

    // A device that merges an export made before the prune ends with the same rows.
    const dir = fresh();
    const merged = new LinksStore(join(dir, "merged", "sponge.sqlite"), OWNER, { now: () => later(31) });
    merged.importLines(unpruned);
    expect(rows(merged)).toEqual(rows(early.store));
    for (const s of [late.store, early.store, merged]) s.close();
  });

  test("links and tiers are derived again when the owner's settings change, as a fresh store would derive them", async () => {
    const dir = fresh();
    const path = join(dir, "store", "sponge.sqlite");
    const home = join(dir, "home");
    const store = new LinksStore(path, OWNER, AT_FIXTURE);
    await indexTranscripts(store, { roots: writeFixture(home) });
    const before = rows(store);
    expect(tiersOf(store, PR)).toEqual(["human:sent:work"]);
    store.close();

    const nobody = { github: [], sites: [] };
    const other = new LinksStore(path, nobody, AT_FIXTURE);
    expect(tiersOf(other, PR)).toEqual(["human:sent:keep"]); // no longer the owner's own work
    expect(other.resolve(PR)!.own).toBe(0);
    const freshOther = new LinksStore(join(dir, "fresh", "sponge.sqlite"), nobody, AT_FIXTURE);
    await indexTranscripts(freshOther, { roots: roots(home) });
    expect(rows(other)).toEqual(rows(freshOther));
    for (const s of [other, freshOther]) s.close();

    const back = new LinksStore(path, OWNER, AT_FIXTURE);
    expect(rows(back)).toEqual(before);
    back.close();
  });

  test("the search indexes are rebuilt when the words they were built with may have changed", async () => {
    const dir = fresh();
    const path = join(dir, "store", "sponge.sqlite");
    const store = new LinksStore(path, OWNER, AT_FIXTURE);
    await indexTranscripts(store, { roots: writeFixture(join(dir, "home")) });
    const before = rows(store);
    store.db.exec("UPDATE meta SET value = '0 sqlite 3.0.0' WHERE name = 'search_index'");
    store.db.exec("INSERT INTO sightings_fts (sightings_fts) VALUES ('delete-all')"); // as if built by other rules
    store.close();
    const reopened = new LinksStore(path, OWNER, AT_FIXTURE);
    expect((reopened.db.query("SELECT value FROM meta WHERE name = 'search_index'").get() as { value: string }).value).toStartWith("1 sqlite ");
    expect(rows(reopened)).toEqual(before);
    reopened.close();
  });
});

describe("read positions", () => {
  test("are forgotten for transcripts that are gone or older than the window read", async () => {
    const dir = fresh();
    const store = new LinksStore(join(dir, "store", "sponge.sqlite"), OWNER, AT_FIXTURE);
    const home = join(dir, "home");
    const r = writeFixture(home);
    await indexTranscripts(store, { roots: r });
    const exec = join(home, "codex/sessions/2026/11/20/rollout-2026-11-20T10-30-00-exec.jsonl");
    const legacy = join(home, "codex/sessions/2026/11/20/rollout-2026-11-20T10-50-00-legacy.jsonl");
    expect(store.fileProgress(exec)).not.toBeNull();
    rmSync(exec);
    const old = (Date.now() - 100 * 864e5) / 1000;
    utimesSync(legacy, old, old);
    const sightings = store.stats().sightings;
    await indexTranscripts(store, { roots: r, sinceMs: Date.now() - 60 * 864e5 });
    expect(store.fileProgress(exec)).toBeNull();
    expect(store.fileProgress(legacy)).toBeNull();
    expect(store.stats().sightings).toBe(sightings); // forgetting where reading stopped drops no sighting
    expect(store.resolve("https://exec-only.org/report")).not.toBeNull();
    store.close();
  });
});
