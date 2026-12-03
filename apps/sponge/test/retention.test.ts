import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { indexTranscripts } from "../src/indexer.ts";
import { DEFAULT_RETENTION, parseRetention } from "../src/retention.ts";
import { list, search } from "../src/search.ts";
import { LinksStore } from "../src/store.ts";
import { stampAt } from "@hraness/coral/hlc";
import { canonicalize, type Owner } from "../src/url.ts";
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

async function storeAt(now: Date, name = "store", automatic = true) {
  const dir = fresh();
  const store = new LinksStore(join(dir, name, "sponge.sqlite"), OWNER, { now: () => now, ...(automatic ? { retention: { automatic } } : {}) });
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
  test("default upkeep keeps history and on-demand cleanup can preview it", async () => {
    const { store } = await storeAt(later(62), "no-automatic-cleanup", false);
    try {
      expect(store.link(key(PR))).not.toBeNull();
      expect(store.keptUntil(key(PR))).toBeNull();
      expect(await store.tendGently()).toBeNull();
      expect(store.prune({ dryRun: true }).sightings).toBeGreaterThan(0);
      expect(store.link(key(PR))).not.toBeNull();
      const history = [...store.exportLines()];
      store.prune();
      expect(store.link(key(PR))).toBeNull();
      store.importLines(history);
      expect(store.link(key(PR))).toBeNull();
    } finally { store.close(); }
  });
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

  // 2,600 pages agents visited (research), three or so to an address, and one a person sent.
  const AGENT = { kind: "agent", provider: "anthropic", app: "claude-code" };
  const bulk = [
    ...Array.from({ length: 2600 }, (_, i) => {
      const c = canonicalize(`https://research-${i % 9}.example.org/page-${i % 900}`)!;
      return JSON.stringify({
        t: "sighting", id: `bulk-${i}`, key: c.key, url: c.url, at: new Date(FIXTURE_NOW.getTime() - (i + 1) * 60_000).toISOString(), relation: "visited", by: AGENT,
        source: "claude", session: `session-${i % 7}`, project: "/work/demo", device: "test-device", label: `page ${i % 900} on write ahead logs`, context: `checkpoint ${i % 13} notes`, secret: false, action: false,
      });
    }),
    JSON.stringify({ t: "sighting", id: "kept", key: key(WAL), url: WAL, at: FIXTURE_NOW.toISOString(), relation: "sent", by: { kind: "human", app: "claude-code" }, source: "claude", session: "session-1", device: "test-device", secret: false, action: false }),
  ];
  const bulkStore = (name: string) => {
    const store = new LinksStore(join(fresh(), name, "sponge.sqlite"), OWNER, { ...AT_FIXTURE, retention: { automatic: true } });
    store.importLines(bulk);
    return store;
  };

  test("thousands of sightings go a few hundred at a time, and others write between the steps", async () => {
    const once = bulkStore("once");
    const dry = once.prune({ now: later(31), dryRun: true });
    expect(once.prune({ now: later(31) })).toEqual(dry);
    expect(dry).toMatchObject({ sightings: 2600, links: 900 });

    const gently = bulkStore("gently");
    // Another program with no patience at all: it fails if the store is ever held when it asks.
    const other = new Database(gently.db.filename);
    other.exec("PRAGMA busy_timeout = 0");
    let wrote = 0;
    let pruning = true;
    const writer = (async () => {
      while (pruning) {
        other.exec("BEGIN IMMEDIATE");
        other.run("INSERT INTO meta (name, value) VALUES ('other', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value", [String(wrote++)]);
        other.exec("COMMIT");
        await Bun.sleep(0);
      }
    })();
    let steps = 0;
    const result = await gently.pruneGently({ now: later(31), stopped: () => (steps++, false) });
    pruning = false;
    await writer;
    other.close();
    expect(result).toEqual(dry);
    expect(steps).toBeGreaterThanOrEqual(4); // 900 addresses go, at most 256 a step
    expect(wrote).toBeGreaterThanOrEqual(steps);
    expect(gently.db.query("SELECT value FROM meta WHERE name = 'pruned_at'").get()).toEqual({ value: later(31).toISOString() });
    expect(rows(gently)).toEqual(rows(once));
    once.close();
    gently.close();
  }, 30_000);

  test("a prune stopped between steps leaves a whole store, and the next one finishes it", async () => {
    const once = bulkStore("once");
    once.prune({ now: later(31) });
    const stopped = bulkStore("stopped");
    expect(await stopped.pruneGently({ now: later(31), stopped: () => true })).toBeNull();
    // One step's worth went: some of the 2,600 expired sightings, far from all.
    const left = (stopped.db.query("SELECT count(*) AS n FROM sightings").get() as { n: number }).n;
    expect(left).toBeLessThan(2601);
    expect(left).toBeGreaterThan(1000);
    // Not recorded as a prune: the one when the lines came in still stands.
    expect(stopped.db.query("SELECT value FROM meta WHERE name = 'pruned_at'").get()).toEqual({ value: FIXTURE_NOW.toISOString() });
    expect(stopped.prune({ now: later(31) })).toMatchObject({ sightings: left - 1 });
    expect(rows(stopped)).toEqual(rows(once));
    once.close();
    stopped.close();
  }, 30_000);

  test("a search index that lacks sightings is built again, and the prune goes on to the same end", async () => {
    const once = bulkStore("once");
    const expected = once.prune({ now: later(31) });
    expect(once.stats().searchIndexRepairs).toBe(0);
    // An index without the rows its store has, as when a store is put together without it: FTS5
    // refuses the first words a prune takes out (SQLITE_CORRUPT_VTAB, "malformed").
    const emptyIndex = (store: LinksStore) => store.db.exec("INSERT INTO sightings_fts (sightings_fts) VALUES ('delete-all')");

    const dry = bulkStore("dry");
    emptyIndex(dry);
    expect(dry.prune({ now: later(31), dryRun: true })).toEqual(expected);
    expect(dry.prune({ now: later(31) })).toEqual(expected);
    expect(rows(dry)).toEqual(rows(once));
    expect(dry.stats().searchIndexRepairs).toBe(1);

    // Part way through a prune the helper takes: what the steps before took is counted once.
    const midway = bulkStore("midway");
    let steps = 0;
    const stopped = () => {
      if (++steps === 2) emptyIndex(midway);
      return false;
    };
    expect(await midway.pruneGently({ now: later(31), stopped })).toEqual(expected);
    expect(rows(midway)).toEqual(rows(once));
    expect(midway.stats().searchIndexRepairs).toBe(1);

    // Refused again after the index was built again: something else is wrong, and the prune says so.
    const again = bulkStore("again");
    emptyIndex(again);
    let rebuilt = false;
    const breakIt = () => {
      if (again.stats().searchIndexRepairs && !again.upkeepDue()) rebuilt = true;
      if (rebuilt) emptyIndex(again);
      return false;
    };
    await expect(again.pruneGently({ now: later(31), stopped: breakIt })).rejects.toThrow("malformed");
    expect(again.stats().searchIndexRepairs).toBe(1);
    for (const s of [once, dry, midway, again]) s.close();
  }, 30_000);

  test("a whole prune lets the log grow while it runs and copies it into the store at the end, stopped or not", async () => {
    const store = bulkStore("log");
    const pages = () => (store.db.query("PRAGMA wal_autocheckpoint").get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
    // [busy, pages in the log, pages of it copied into the store]. NOOP only reports; an SQLite that
    // doesn't know it copies instead, and what is checked below holds either way.
    const log = () => Object.values(store.db.query("PRAGMA wal_checkpoint(NOOP)").get() as object);
    expect(pages()).toBe(1000);
    // A slice, as indexing takes, leaves SQLite's own copying alone.
    const during: number[] = [];
    expect(await store.tendGently({ budgetMs: 0 })).toBeNull();
    expect(pages()).toBe(1000);
    expect(await store.pruneGently({ now: later(31), stopped: () => (during.push(pages()), true) })).toBeNull();
    expect(during).toEqual([16_000]);
    expect(pages()).toBe(1000);
    const [, logged, copied] = log();
    expect(logged).toBe(copied);
    // Two at once on one connection: it stays grown until the last ends.
    let first: Promise<unknown> | null = null;
    await store.pruneGently({
      now: later(31),
      stopped: () => {
        first ??= store.tendGently();
        during.push(pages());
        return false;
      },
    });
    expect(during.at(-1)).toBe(16_000);
    await first;
    expect(pages()).toBe(1000);
    store.close();
  }, 30_000);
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
    const merged = new LinksStore(join(dir, "merged", "sponge.sqlite"), OWNER, { now: () => later(31), retention: { automatic: true } });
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
    await other.tendGently();
    expect(tiersOf(other, PR)).toEqual(["human:sent:keep"]); // no longer the owner's own work
    expect(other.resolve(PR)!.own).toBe(0);
    const freshOther = new LinksStore(join(dir, "fresh", "sponge.sqlite"), nobody, AT_FIXTURE);
    await indexTranscripts(freshOther, { roots: roots(home) });
    expect(rows(other)).toEqual(rows(freshOther));
    for (const s of [other, freshOther]) s.close();

    const back = new LinksStore(path, OWNER, AT_FIXTURE);
    await back.tendGently();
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

describe("upkeep after new rules, settings or SQLite goes in steps", () => {
  const AGENT = { kind: "agent", provider: "anthropic", app: "claude-code" };
  const nobody: Owner = { github: [], sites: [] };
  const minute = (i: number) => new Date(FIXTURE_NOW.getTime() - (i + 1) * 60_000).toISOString();
  // 2,800 sightings of 1,400 addresses, half of them the owner's own pull requests, and 600 marks
  // and 600 threads: more than a step of each kind of upkeep.
  const many = [
    ...Array.from({ length: 2800 }, (_, i) => {
      const c = canonicalize(i % 2 ? `https://github.com/demo-owner/app/pull/${(i >> 1) % 700}` : `https://research.example.org/page-${(i >> 1) % 700}`)!;
      return JSON.stringify({
        t: "sighting", id: `many-${i}`, key: c.key, url: c.url, at: minute(i), relation: "visited", by: AGENT, source: "claude", session: `session-${i % 7}`,
        project: "/work/demo", device: "test-device", label: `page ${i % 700} on write ahead logs`, context: `checkpoint ${i % 13} notes`, secret: false,
      });
    }),
    ...Array.from({ length: 600 }, (_, i) =>
      JSON.stringify({
        t: "mark", id: `mark-${i}`, key: canonicalize(`https://github.com/demo-owner/app/pull/${i}`)!.key, field: "read", value: JSON.stringify(minute(i)),
        stamp: stampAt(FIXTURE_NOW.getTime() - i * 1000, "test-device"), device: "test-device",
      }),
    ),
    ...Array.from({ length: 600 }, (_, i) =>
      JSON.stringify({
        t: "post", id: `post-${i}`, thread: `thread-${String(i).padStart(4, "0")}`, kind: "link", at: minute(i), title: `Made-up post ${i}`,
        url: `https://research.example.org/page-${i}`, device: "test-device", by: AGENT,
      }),
    ),
  ];
  // Opened again with no upkeep at open, and steps that end by count alone, so where each ends
  // doesn't depend on how fast the machine is.
  const STEPS = { ...AT_FIXTURE, upkeepAtOpenMs: 0, stepMs: Infinity };
  const manyStore = (name: string, owner: Owner = OWNER) => {
    const store = new LinksStore(join(fresh(), name, "sponge.sqlite"), owner, { ...AT_FIXTURE, retention: { automatic: true } });
    store.importLines(many);
    return store;
  };
  const derived = (store: LinksStore) => ({
    ...rows(store),
    state: store.db.query("SELECT * FROM link_state ORDER BY key").all(),
    threads: store.db.query("SELECT * FROM threads ORDER BY thread").all(),
  });
  const meta = (store: LinksStore, name: string) => (store.db.query("SELECT value FROM meta WHERE name = ?").get(name) as { value: string } | null)?.value;
  const progress = (store: LinksStore) => JSON.parse(meta(store, "derive") ?? "null");

  test("each program that opens the store takes a step, the next goes on from there, and the end is what a fresh store derives", async () => {
    const store = manyStore("store");
    const path = store.db.filename;
    store.close();
    const want = manyStore("fresh", nobody);
    const first = new LinksStore(path, nobody, STEPS);
    expect(progress(first)).toMatchObject({ phase: "tiers", after: 2000 });
    const second = new LinksStore(path, nobody, STEPS);
    expect(progress(second)).toMatchObject({ phase: "links", after: "" });
    const phases: string[] = [];
    for (let turn = 0; first.upkeepDue(); turn++) {
      expect(turn).toBeLessThan(50);
      const phase = progress(first).phase;
      if (phases.at(-1) !== phase) phases.push(phase);
      // Not due to prune, so each takes one step of upkeep.
      await (turn % 2 ? first : second).tendGently({ budgetMs: 0 });
    }
    expect(phases).toEqual(["links", "state", "threads"]);
    expect(second.upkeepDue()).toBe(false);
    expect(meta(first, "derive")).toBeUndefined();
    expect(meta(first, "rules")).toBe(meta(want, "rules")!);
    expect(derived(first)).toEqual(derived(want));
    for (const s of [first, second, want]) s.close();
  }, 30_000);

  test("a prune waits while upkeep for other settings is under way, and finishes upkeep for its own first", () => {
    const store = manyStore("store");
    const path = store.db.filename;
    const other = new LinksStore(path, nobody, STEPS);
    expect(store.prune({ now: later(31) })).toEqual({ sightings: 0, links: 0, searches: 0, posts: 0, postFiles: 0, postBytes: 0, uses: 0, waitedFor: "upkeep" });
    expect(meta(store, "pruned_at")).toBe(FIXTURE_NOW.toISOString());
    other.upkeep();
    // Back to the owner's settings: the program that opens the store last starts upkeep for them.
    const back = new LinksStore(path, OWNER, STEPS);
    expect(back.upkeepDue()).toBe(true);
    const control = manyStore("control");
    expect(back.prune({ now: later(31) })).toEqual(control.prune({ now: later(31) }));
    expect(back.upkeepDue()).toBe(false);
    expect(derived(back)).toEqual(derived(control));
    for (const s of [store, other, back, control]) s.close();
  }, 30_000);

  test("the search index is built again in steps: what is added meanwhile goes in once, and a prune finishes the index first", async () => {
    const store = manyStore("store");
    const path = store.db.filename;
    store.db.exec("UPDATE meta SET value = '0 sqlite 3.0.0' WHERE name = 'search_index'");
    store.close();
    const control = manyStore("control");
    const reopened = new LinksStore(path, OWNER, STEPS);
    // The first step drops the old index, so nothing is found until the sightings go in again.
    expect(reopened.upkeepDue()).toBe(true);
    const found = (s: LinksStore, text: string) => search(s, { text, limit: 5, textOnly: true }).length;
    expect([found(reopened, "write ahead logs"), found(control, "write ahead logs")]).toEqual([0, 5]);
    for (const s of [reopened, control]) s.save({ id: "meanwhile", url: BUN, at: FIXTURE_NOW.toISOString(), by: { kind: "human", app: "claude-code" }, source: "cli" });
    expect([found(reopened, "bun"), found(control, "bun")]).toEqual([1, 1]);
    await reopened.tendGently({ budgetMs: 0 });
    expect(reopened.upkeepDue()).toBe(true);
    expect(reopened.prune({ now: later(31) })).toEqual(control.prune({ now: later(31) }));
    expect(meta(reopened, "reindex")).toBeUndefined();
    expect(meta(reopened, "search_index")).toBe(meta(control, "search_index")!);
    expect(derived(reopened)).toEqual(derived(control));
    for (const s of [reopened, control]) s.close();
  }, 30_000);

  test("progress that can't be read starts over", () => {
    const store = manyStore("store");
    const path = store.db.filename;
    store.db.exec(`INSERT INTO meta (name, value) VALUES ('derive', '{"rules":'), ('reindex', 'not progress') ON CONFLICT(name) DO UPDATE SET value = excluded.value`);
    store.close();
    const reopened = new LinksStore(path, OWNER, STEPS);
    expect(progress(reopened)).toMatchObject({ phase: "tiers", after: 2000 });
    expect(JSON.parse(meta(reopened, "reindex")!)).toMatchObject({ until: null, after: 0 });
    reopened.upkeep();
    const control = manyStore("control");
    expect([meta(reopened, "derive"), meta(reopened, "reindex")]).toEqual([undefined, undefined]);
    expect(derived(reopened)).toEqual(derived(control));
    for (const s of [reopened, control]) s.close();
  }, 30_000);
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
