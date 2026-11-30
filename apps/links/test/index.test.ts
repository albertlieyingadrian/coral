import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { indexTranscripts } from "../src/indexer.ts";
import { list, search } from "../src/search.ts";
import { LinksStore } from "../src/store.ts";
import { canonicalize } from "../src/url.ts";
import { AT_FIXTURE, CLAUDE_SESSION, CODEX_SESSION, OWNER, SECRETS, fixtureFiles, roots, tempDir, writeFixture } from "./fixture.ts";

const dirs: string[] = [];
const fresh = () => {
  const d = tempDir();
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const key = (url: string) => canonicalize(url)!.key;

async function indexedStore(): Promise<{ store: LinksStore; dir: string; db: string }> {
  const dir = fresh();
  const db = join(dir, "store", "links.sqlite");
  const store = new LinksStore(db, OWNER, AT_FIXTURE);
  await indexTranscripts(store, { roots: writeFixture(join(dir, "home")) });
  return { store, dir, db };
}

/** What a store means, without the parts that differ by device or by when it ran. */
function contents(store: LinksStore) {
  const sightings = store.db.query("SELECT id, key, url, at, relation, by_json, source, session, project, label, context, note, secret, action FROM sightings ORDER BY id").all();
  const links = store.db.query("SELECT * FROM links ORDER BY key").all();
  const state = store.db.query("SELECT * FROM link_state ORDER BY key").all();
  const marks = store.db.query("SELECT id, key, field, value, stamp FROM marks ORDER BY id").all();
  const sessions = store.db.query("SELECT id, source, title, title_final, project, first_at, last_at FROM sessions ORDER BY id").all();
  const pages = store.db.query("SELECT id, key, at, how, title, text, source, session FROM pages ORDER BY id").all();
  const fts = ["wal checkpoints", "duckdb", "arxiv", "durable storage", "starvation", "bun docs"].map((text) => search(store, { text, limit: 50 }).map((h) => [h.link.key, h.about ?? null]));
  return { sightings, links, state, marks, sessions, pages, fts };
}

describe("who sent what", async () => {
  const { store } = await indexedStore();
  const by = (url: string) =>
    store.db.query("SELECT relation, by_kind, by_json FROM sightings WHERE key = ? ORDER BY at, id").all(key(url)).map((r: any) => {
      const p = JSON.parse(r.by_json);
      return `${r.by_kind}:${r.relation}${p.subagent ? ":subagent" : ""}${p.via ? `:${p.via}` : ""}`;
    }).sort(); // sightings from one message share a time

  test("a person's message", () => {
    expect(by("https://bun.sh/docs/api/sqlite")).toEqual(["agent:sent", "human:sent"]);
    expect(by("https://arxiv.org/abs/2401.00001")).toEqual(["agent:visited", "human:sent"]);
    expect(by("https://lobste.rs/s/abc123")).toEqual(["human:sent"]);
  });

  test("agents, subagents and tools", () => {
    expect(by("https://www.sqlite.org/wal.html")).toEqual(["agent:sent", "agent:visited"]);
    expect(by("https://duckdb.org/docs/stable/sql/introduction")).toEqual(["agent:mentioned", "agent:mentioned:subagent", "agent:mentioned:subagent-brief"]);
    expect(by("https://motherduck.com/blog/duckdb-wal")).toEqual(["agent:mentioned:subagent", "agent:visited:subagent"]);
    expect(by("https://openreview.net/forum?id=xyz123")).toEqual(["agent:sent"]);
  });

  test("automations", () => {
    expect(by("https://github.com/demo-owner/app/actions/runs/123")).toEqual(["automation:sent:task-notification"]);
    expect(by("http://localhost:5173/")).toEqual(["automation:sent:command-output"]);
    expect(by("https://status.demo-service.io/")).toEqual(["automation:sent:sdk"]);
    expect(by("https://exec-only.org/report")).toEqual(["automation:sent:exec"]);
  });

  test("never indexed: tool output, client context, summaries, synthetic replies, approval reviews", () => {
    for (const url of ["https://www.sqlite.org/fileformat2.html", "https://meta-context.org/page", "https://summary-only.org/x", "https://synthetic-model.org/", "https://guardian-only.org/"])
      expect(by(url)).toEqual([]);
  });

  test("sessions get titles: the agent-written one, else the first thing the person said", () => {
    const title = (id: string) => (store.db.query("SELECT title FROM sessions WHERE id = ?").get(id) as { title: string } | null)?.title;
    expect(title(CLAUDE_SESSION)).toBe("SQLite WAL checkpoints");
    expect(title(CODEX_SESSION)).toBe("Summarize https://arxiv.org/abs/2401.00001 for me");
  });
});

describe("the reading list", async () => {
  const { store } = await indexedStore();
  const reading = new Set(list(store, { view: "reading", limit: 500 }).map((h) => h.link.key));

  test("never hides a link a person sent, whatever its kind", () => {
    const sent = store.db.query("SELECT DISTINCT key FROM sightings WHERE by_kind = 'human' AND relation = 'sent'").all() as { key: string }[];
    expect(sent.length).toBeGreaterThanOrEqual(9);
    for (const { key } of sent) expect(reading.has(key)).toBe(true);
    // Including the ones the noise rules would hide if an agent had sent them.
    for (const url of ["https://demo-git-main.vercel.app/?_vercel_share=any", "https://github.com/demo-owner/app/pull/42", "http://localhost:3000/admin"]) expect(reading.has(key(url))).toBe(true);
  });

  test("shows what agents sent, without work noise, automation-only or subagent-only links", () => {
    expect(reading.has(key("https://www.sqlite.org/wal.html"))).toBe(true);
    expect(reading.has(key("https://docs.github.com/en/rest"))).toBe(true);
    for (const url of ["https://github.com/demo-owner/app/actions/runs/123", "http://localhost:5173/", "https://duckdb.org/docs/stable/sql/introduction", "https://motherduck.com/blog/duckdb-wal", "https://exec-only.org/report"])
      expect(reading.has(key(url))).toBe(false);
  });

  test("a saved link always shows; archiving hides it from the list but not from search", () => {
    const s = store.save({ url: "https://github.com/demo-owner/app/pull/7", by: { kind: "human" }, source: "test", note: "review later" })!;
    expect(list(store, { view: "reading", limit: 500 }).some((h) => h.link.key === s.key)).toBe(true);
    store.mark(s.key, "archived", true);
    expect(list(store, { view: "reading", limit: 500 }).some((h) => h.link.key === s.key)).toBe(false);
    expect(search(store, { text: "review later" }).some((h) => h.link.key === s.key)).toBe(true);
  });
});

describe("search", async () => {
  const { store } = await indexedStore();
  test("finds a link by the words around it, not only its title", () => {
    expect(search(store, { text: "durable storage talk" })[0]?.link.key).toBe(key("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
    expect(search(store, { text: "checkpoints" }).map((h) => h.link.host)).toContain("bun.sh");
  });
  test("searches everything, filters by who", () => {
    expect(search(store, { text: "duckdb" }).length).toBeGreaterThan(0);
    const human = search(store, { text: "wal checkpoints", by: "human" });
    expect(human.map((h) => h.link.key)).toEqual([key("https://bun.sh/docs/api/sqlite")]);
  });
  test("finds a page by what tools reported about it, and names it by its search title", () => {
    const wal = search(store, { text: "checkpoint starvation readers" });
    expect(wal[0]?.link.key).toBe(key("https://www.sqlite.org/wal.html"));
    expect(wal[0]?.about).toContain("checkpoint starvation");
    expect(wal[0]?.best?.relation).toBeString(); // still explained by a sighting
    expect(store.resolve("https://bun.sh/docs/api/sqlite")!.title).toBe("SQLite – Bun Docs");
  });
  test("page text alone does not make a link, and failed fetches and credentialed pages say nothing", () => {
    expect(store.resolve("https://litestream.io/")).toBeNull();
    expect(search(store, { text: "litestream" })).toEqual([]);
    expect(search(store, { text: "missingpageword" })).toEqual([]);
    expect(store.db.query("SELECT count(*) AS n FROM pages WHERE title LIKE '%private replication%'").get()).toEqual({ n: 0 });
  });
  test("can leave out a session, for held-out evaluation", () => {
    expect(search(store, { text: "summarize arxiv" }).length).toBeGreaterThan(0);
    expect(search(store, { text: "summarize", excludeSession: CODEX_SESSION }).some((h) => h.link.host === "arxiv.org")).toBe(false);
  });
});

describe("no credential reaches the store", () => {
  test("in any table, the search index or the write-ahead log", async () => {
    const { store, db } = await indexedStore();
    store.save({ url: `https://api.demo.io/?api_key=${SECRETS.query}`, by: { kind: "human" }, source: "test", note: `the key is ${SECRETS.anthropic}` });
    const link = store.resolve("https://bun.sh/docs/api/sqlite")!;
    store.mark(link.key, "title", `Bun ${SECRETS.github}`);
    const files = [db, db + "-wal"].filter(existsSync);
    const before = Buffer.concat(files.map((f) => readFileSync(f))).toString("latin1");
    store.close();
    const after = [db, db + "-wal"].filter(existsSync).map((f) => readFileSync(f).toString("latin1")).join("");
    for (const bytes of [before, after]) {
      for (const secret of Object.values(SECRETS)) {
        // The search index stores lowercased words split at punctuation, so look for those too.
        const pieces = [secret, secret.toLowerCase(), ...secret.toLowerCase().split(/[^a-z0-9]+/).filter((p) => p.length >= 10)];
        for (const piece of pieces) expect({ secret, found: bytes.includes(piece) }).toEqual({ secret, found: false });
      }
    }
  });
});

describe("reading in pieces gives the same store as reading once", () => {
  test("appends, half-written lines and a second pass", async () => {
    const once = await indexedStore();

    const dir = fresh();
    const store = new LinksStore(join(dir, "store", "links.sqlite"), OWNER, AT_FIXTURE);
    const home = join(dir, "home");
    const files = fixtureFiles();
    // First pass: each file holds its first half and half of the next line, with no newline yet.
    const rest = new Map<string, string>();
    for (const [rel, lines] of Object.entries(files)) {
      const path = join(home, rel);
      mkdirSync(dirname(path), { recursive: true });
      const cut = Math.floor(lines.length / 2);
      const head = lines.slice(0, cut).map((l) => l + "\n").join("");
      const next = lines.slice(cut).map((l) => l + "\n").join("");
      const split = Math.floor(next.length / 3);
      writeFileSync(path, head + next.slice(0, split));
      rest.set(path, next.slice(split));
    }
    await indexTranscripts(store, { roots: roots(home) });
    await indexTranscripts(store, { roots: roots(home) }); // nothing new: no change
    for (const [path, tail] of rest) appendFileSync(path, tail);
    await indexTranscripts(store, { roots: roots(home) });
    await indexTranscripts(store, { roots: roots(home) });

    expect(contents(store)).toEqual(contents(once.store));
    store.rebuildDerived();
    expect(contents(store)).toEqual(contents(once.store));
  });

  test("a transcript replaced by a new file is read again from the start", async () => {
    const dir = fresh();
    const store = new LinksStore(join(dir, "store", "links.sqlite"), OWNER, AT_FIXTURE);
    const home = join(dir, "home");
    const [rel, lines] = Object.entries(fixtureFiles())[0]!;
    writeFixture(home, { [rel]: lines });
    await indexTranscripts(store, { roots: roots(home) });
    const n = store.stats().sightings;
    const path = join(home, rel);
    rmSync(path);
    writeFileSync(path, lines.slice(0, 3).map((l) => l + "\n").join("")); // shorter, new inode
    await indexTranscripts(store, { roots: roots(home) });
    expect(store.stats().sightings).toBe(n); // the same sightings again: nothing new, nothing lost
    expect(store.fileProgress(path)!.offset).toBe(readFileSync(path).length);
  });
});

describe("merging devices", () => {
  test("order and repetition do not matter", async () => {
    const dir = fresh();
    const home = join(dir, "home");
    const all = roots(home);
    writeFixture(home);
    const a = new LinksStore(join(dir, "a", "links.sqlite"), OWNER, AT_FIXTURE);
    const b = new LinksStore(join(dir, "b", "links.sqlite"), OWNER, AT_FIXTURE);
    await indexTranscripts(a, { roots: [all[0]!] }); // device A has the Claude sessions
    await indexTranscripts(b, { roots: [all[1]!] }); // device B has the Codex ones
    const shared = key("https://bun.sh/docs/api/sqlite");
    a.save({ url: "https://bun.sh/docs/api/sqlite", by: { kind: "human" }, source: "test", note: "from A" });
    b.save({ url: "https://bun.sh/docs/api/sqlite", by: { kind: "human" }, source: "test", note: "from B" });
    a.mark(shared, "archived", true);
    a.mark(shared, "title", "Bun SQLite (A)");
    await Bun.sleep(2);
    b.mark(shared, "archived", false);
    const ea = [...a.exportLines()];
    const eb = [...b.exportLines()];

    const merged = (name: string, ...parts: string[][]) => {
      const s = new LinksStore(join(dir, name, "links.sqlite"), OWNER, AT_FIXTURE);
      for (const p of parts) s.importLines(p);
      return s;
    };
    const ab = merged("ab", ea, eb);
    const ba = merged("ba", eb, ea);
    const twice = merged("twice", eb, ea, eb, [...ea].reverse());
    expect(contents(ba)).toEqual(contents(ab));
    expect(contents(twice)).toEqual(contents(ab));
    // The later mark wins on every device, and each field resolves on its own.
    const link = ab.link(shared)!;
    expect(link.archived).toBe(0);
    expect(link.custom_title).toBe("Bun SQLite (A)");
    // Exports carry everything: A and B merged hold both devices' sightings.
    expect(ab.stats().sightings).toBe(a.stats().sightings + b.stats().sightings);
  });
});
