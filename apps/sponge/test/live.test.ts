/**
 * Keeping the store current while Sponge serves: the scanner, the watcher loop, what changed, the
 * page's stream and `serve --json`. Every transcript, store, post and address here is made up.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, realpathSync, rmSync, utimesSync, writeFileSync, type watch as Watch } from "node:fs";
import { dirname, join } from "node:path";
import { putRecord } from "@hraness/coral/drop";
import { StoreEvents, type Attention, type Change, type TabRequest } from "../src/events.ts";
import { Live, type Round } from "../src/live.ts";
import type { PostInput } from "../src/posts.ts";
import { newEnvelope, type SpongeRecord } from "../src/records.ts";
import { Scanner } from "../src/scan.ts";
import { serveLinks } from "../src/server.ts";
import { LinksStore, type PruneResult } from "../src/store.ts";
import type { Principal } from "../src/types.ts";
import { canonicalize } from "../src/url.ts";
import { AT_FIXTURE, CLAUDE_SESSION, FIXTURE_NOW, OWNER, at, tempDir, writeFixture } from "./fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = realpathSync(tempDir("sponge-live-"));
  dirs.push(d);
  return d;
};

const CLAUDE: Principal = { kind: "agent", provider: "anthropic", app: "claude-code" };
const CODEX: Principal = { kind: "agent", provider: "openai", app: "codex" };
const PERSON: Principal = { kind: "human", app: "oh-sponge" };
const NOW = new Date(Date.UTC(2026, 10, 20, 12, 0, 0));
const key = (url: string) => canonicalize(url)!.key;
const newId = () => randomBytes(8).toString("hex");
const MAIN = `claude/projects/-work-demo/${CLAUDE_SESSION}.jsonl`;

let line = 0;
/** A person's message in a Claude Code transcript, naming an address. */
const said = (url: string) =>
  JSON.stringify({ type: "user", sessionId: CLAUDE_SESSION, cwd: "/work/demo", uuid: `live-${++line}`, timestamp: at(40), message: { role: "user", content: `Have a look at ${url}` }, origin: { kind: "human" } }) + "\n";

/** Wait until `ready` holds, checking every few milliseconds. Returns how long it took. */
async function until(ready: () => unknown, ms = 5000): Promise<number> {
  const started = performance.now();
  while (!ready()) {
    if (performance.now() - started > ms) throw new Error(`not within ${ms} ms`);
    await Bun.sleep(10);
  }
  return performance.now() - started;
}

/** Transcripts written a moment ago, a store, and their roots. */
function home(): { dir: string; root: string; store: LinksStore; path: string; roots: ReturnType<typeof writeFixture> } {
  const dir = scratch();
  const roots = writeFixture(join(dir, "home"));
  const path = join(dir, "store", "sponge.sqlite");
  return { dir, root: join(dir, "home"), store: new LinksStore(path, OWNER, AT_FIXTURE), path, roots };
}

/** A watcher that reports only what the test says, to stand in for events the system lost. */
function fakeWatch() {
  const listeners = new Map<string, (type: string, name: string | null) => void>();
  const watch = ((path: string, _options: unknown, listener: (type: string, name: string | null) => void) => {
    listeners.set(path, listener);
    return {
      close: () => listeners.delete(path),
      on() {
        return this;
      },
    };
  }) as unknown as typeof Watch;
  return { watch, fire: (path: string, name: string | null) => listeners.get(path)?.("change", name), listeners };
}

/** A post as `oh-sponge post` adds it: a link from Claude Code, unless `over` says otherwise. */
function post(store: LinksStore, over: Partial<PostInput> = {}): { id: string; thread: string } {
  const id = newId();
  const input: PostInput = {
    id, at: store.now().toISOString(), by: CLAUDE, session: "session-a", kind: "link", title: "Coverage by package", why: "You asked which packages lack tests",
    url: `https://example.org/coverage/${id}`, scope: "github.com/acme/widgets", place: "acme/widgets", ...over,
  };
  return { id: input.id, ...store.posts.add(input, "cli") };
}

function movable(): { now: () => Date; to: (ms: number) => void } {
  let ms = NOW.getTime();
  return { now: () => new Date(ms), to: (offset) => void (ms = NOW.getTime() + offset) };
}

describe("the scanner", () => {
  test("a walk finds every transcript, then only what changed since it was read", () => {
    const { root, roots } = home();
    const scanner = new Scanner();
    const first = scanner.walk(roots);
    expect(first.changed.length).toBe(6);
    expect(first.all.length).toBe(6);
    for (const f of first.changed) scanner.seen(f);
    expect(scanner.walk(roots).changed).toEqual([]);
    appendFileSync(join(root, MAIN), said("https://example.org/a"));
    expect(scanner.walk(roots).changed.map((f) => f.path)).toEqual([join(root, MAIN)]);
  });

  test("a quick look finds new transcripts and folders, and not a transcript that grew", () => {
    const { root, roots } = home();
    const scanner = new Scanner();
    for (const f of scanner.walk(roots).changed) scanner.seen(f);
    const known = join(root, "claude/projects/-work-demo/33333333-3333-4333-8333-333333333333.jsonl");
    const deep = join(root, "codex/sessions/2026/11/21/rollout-2026-11-21T09-00-00-new.jsonl");
    writeFileSync(known, said("https://example.org/b"));
    mkdirSync(dirname(deep), { recursive: true });
    writeFileSync(deep, "{}\n");
    // A transcript grows in a folder where nothing was added: its time stays, so it is not read.
    appendFileSync(join(root, "codex/sessions/2026/11/20/rollout-2026-11-20T10-30-00-exec.jsonl"), "{}\n");
    expect(scanner.quick().map((f) => f.path).sort()).toEqual([deep, known].sort());
  });

  test("checks recently changed transcripts, and a folder an event named", () => {
    const { root, roots } = home();
    const cold = join(root, "claude/projects/-work-demo", `${CLAUDE_SESSION}/subagents/agent-a1.jsonl`);
    const hourAgo = new Date(Date.now() - 36e5);
    utimesSync(cold, hourAgo, hourAgo);
    const scanner = new Scanner();
    for (const f of scanner.walk(roots).changed) scanner.seen(f);
    appendFileSync(join(root, MAIN), said("https://example.org/d"));
    appendFileSync(cold, "{}\n");
    expect(scanner.recent(Date.now(), 15 * 60_000).map((f) => f.path)).toEqual([join(root, MAIN)]);
    expect(scanner.folder(roots[0]!, dirname(cold)).map((f) => f.path)).toEqual([cold]);
    // A folder outside the root is not read.
    expect(scanner.folder(roots[0]!, root)).toEqual([]);
  });

  test("forgets a folder that is gone, and what was in it", () => {
    const { root, roots } = home();
    const scanner = new Scanner();
    for (const f of scanner.walk(roots).changed) scanner.seen(f);
    const before = scanner.size;
    rmSync(join(root, "codex"), { recursive: true });
    expect(scanner.quick()).toEqual([]);
    expect(scanner.size.files).toBe(before.files - 4);
    expect(scanner.size.folders).toBeLessThan(before.folders);
  });
});

describe("the live loop", () => {
  test("reads a transcript within a moment of a write, and a new one in a new folder", async () => {
    const { root, store, roots } = home();
    await Bun.sleep(100); // so the fixture's own writes are not reported as events
    const live = new Live(store, { roots: () => roots });
    await live.ready;
    try {
      expect(live.describe()).toMatchObject({ watching: 2, roots: 2, files: 6, waiting: 0 });
      appendFileSync(join(root, MAIN), said("https://example.org/appended"));
      const appended = await until(() => store.link(key("https://example.org/appended")));
      const fresh = join(root, "claude/projects/-work-other/44444444-4444-4444-8444-444444444444.jsonl");
      mkdirSync(dirname(fresh), { recursive: true });
      writeFileSync(fresh, said("https://example.org/new-session"));
      const created = await until(() => store.link(key("https://example.org/new-session")));
      // The promise is within 5 seconds; it is usually a tenth of one.
      expect(Math.max(appended, created)).toBeLessThan(5000);
    } finally {
      await live.stop();
    }
  });

  test("finds what a lost event would have named: the hot set, then a quick look, then a walk", async () => {
    const { root, store, roots } = home();
    const cold = join(root, "claude/projects/-work-cold/55555555-5555-4555-8555-555555555555.jsonl");
    mkdirSync(dirname(cold), { recursive: true });
    writeFileSync(cold, said("https://example.org/old"));
    const hourAgo = new Date(Date.now() - 36e5);
    utimesSync(cold, hourAgo, hourAgo);
    const fake = fakeWatch();
    const found = new Map<string, Round["kind"]>();
    const watching = ["https://example.org/hot", "https://example.org/unnamed", "https://example.org/cold"];
    const live = new Live(store, {
      roots: () => roots, watch: fake.watch, settleMs: 10, quickEveryMs: 150, walkEveryMs: 600,
      onRound: (round) => {
        for (const url of watching) if (!found.has(url) && store.link(key(url))) found.set(url, round.kind);
      },
    });
    await live.ready;
    const codex = roots[1]!.path;
    const elsewhere = () => fake.fire(codex, "2026/11/20/rollout-2026-11-20T10-30-00-exec.jsonl");
    try {
      // A transcript just read grows, and the only event names another folder.
      appendFileSync(join(root, MAIN), said("https://example.org/hot"));
      elsewhere();
      await until(() => found.has("https://example.org/hot"));
      expect(found.get("https://example.org/hot")).toBe("events");
      // A new transcript in a known folder that no event named.
      writeFileSync(join(root, "claude/projects/-work-demo/66666666-6666-4666-8666-666666666666.jsonl"), said("https://example.org/unnamed"));
      elsewhere();
      await until(() => found.has("https://example.org/unnamed"));
      expect(found.get("https://example.org/unnamed")).toBe("quick");
      // A transcript untouched for an hour grows, and its event is lost.
      appendFileSync(cold, said("https://example.org/cold"));
      elsewhere();
      await until(() => found.has("https://example.org/cold"));
      expect(found.get("https://example.org/cold")).toBe("walk");
    } finally {
      await live.stop();
    }
  });

  test("takes in a record from the drop folder within a second", async () => {
    const { dir, store } = home();
    const folder = join(dir, "drop");
    const live = new Live(store, { roots: () => [], drop: [folder] });
    await live.ready;
    try {
      const record = { ...newEnvelope(CODEX, "session-a", "/work/demo", FIXTURE_NOW), kind: "save", url: "https://www.sqlite.org/wal.html" } as SpongeRecord;
      putRecord([folder], record.id, record);
      expect(await until(() => store.link(key("https://www.sqlite.org/wal.html")), 1000)).toBeLessThan(1000);
    } finally {
      await live.stop();
    }
  });

  test("notices another program's write through the store's log", async () => {
    const { store, path } = home();
    const events = new StoreEvents(store);
    const changes: Change[] = [];
    events.onChange((c) => changes.push(c));
    const live = new Live(store, { roots: () => [], storeFile: path, onRound: () => events.check() });
    await live.ready;
    try {
      // Another process, as an agent's `post` is: the watcher on the log hears nothing from a
      // second connection in this one.
      const save = `import { LinksStore } from ${JSON.stringify(join(import.meta.dir, "../src/store.ts"))};
        const store = new LinksStore(${JSON.stringify(path)}, ${JSON.stringify(OWNER)}, { now: () => new Date(${FIXTURE_NOW.getTime()}) });
        store.save({ url: "https://bun.sh/docs/api/sqlite", by: ${JSON.stringify(PERSON)}, source: "cli" });
        store.close();`;
      const other = Bun.spawn([process.execPath, "-e", save], { stdout: "ignore", stderr: "inherit" });
      expect(await other.exited).toBe(0);
      expect(await until(() => changes.some((c) => c.links), 1000)).toBeLessThan(1000);
    } finally {
      await live.stop();
    }
  });

  test("does nothing between events: no polling, and its own writes don't keep it busy", async () => {
    const { store, path, roots } = home();
    const fake = fakeWatch();
    let rounds = 0;
    const live = new Live(store, { roots: () => roots, watch: fake.watch, settleMs: 10, quickEveryMs: 50, walkEveryMs: 100, onRound: () => rounds++ });
    await live.ready;
    await Bun.sleep(400);
    expect(rounds).toBe(1);
    await live.stop();

    // With the real watcher on the store's log, its own first reading wakes it once or twice, then it rests.
    let real = 0;
    const second = new Live(store, { roots: () => roots, storeFile: path, onRound: () => real++ });
    await second.ready;
    await Bun.sleep(300);
    const settled = real;
    await Bun.sleep(400);
    expect(real).toBe(settled);
    expect(settled).toBeLessThanOrEqual(3);
    await second.stop();
  });

  test("reads a backlog a turn at a time, newest first, until it is done", async () => {
    const { root, store, roots } = home();
    const files = new Scanner().walk(roots).all.map((f) => f.path).sort();
    // The newest is the one written last below.
    files.forEach((path, i) => {
      const t = new Date(Date.now() - (files.length - i) * 60_000);
      utimesSync(path, t, t);
    });
    const newest = files.at(-1)!;
    const rounds: Round[] = [];
    let firstRead: string[] = [];
    const live = new Live(store, {
      roots: () => roots, watch: fakeWatch().watch, budgetMs: 0,
      onRound: (round) => {
        if (!rounds.length) firstRead = store.filePaths();
        rounds.push(round);
      },
    });
    try {
      await until(() => rounds.length && rounds.at(-1)!.waiting === 0);
      expect(firstRead).toEqual([newest]);
      expect(rounds[0]!.waiting).toBe(files.length - 1);
      expect(rounds.reduce((n, r) => n + r.files, 0)).toBe(files.length);
      expect(store.filePaths().sort()).toEqual(files);
      expect(root).toBeTruthy();
    } finally {
      await live.stop();
    }
  });

  test("goes on with upkeep another program left, beside its rounds, and says when it is done", async () => {
    const { store: first, path, roots } = home();
    first.importLines(
      Array.from({ length: 1200 }, (_, i) => {
        const c = canonicalize(`https://example.org/page-${i}`)!;
        return JSON.stringify({ t: "sighting", id: `page-${i}`, key: c.key, url: c.url, at: at(30), relation: "visited", by: CLAUDE, source: "claude", session: "session-a", device: "test-device", secret: false });
      }),
    );
    // As a program with other settings leaves it: links derived by other rules.
    first.db.query("UPDATE meta SET value = 'other rules' WHERE name = 'rules'").run();
    first.close();
    const store = new LinksStore(path, OWNER, { ...AT_FIXTURE, upkeepAtOpenMs: 0 });
    expect(store.upkeepDue()).toBe(true);
    const tended: (PruneResult | null)[] = [];
    const live = new Live(store, { roots: () => roots, onTended: (pruned) => tended.push(pruned) });
    await live.ready;
    try {
      await until(() => tended.length > 0);
      expect(tended).toEqual([null]);
      expect(store.upkeepDue()).toBe(false);
      expect(store.db.query("SELECT value FROM meta WHERE name = 'derive'").get()).toBeNull();
    } finally {
      await live.stop();
    }
  });

  test("stopping waits for a round in progress and lets go of every watcher", async () => {
    const { store, roots, dir } = home();
    const live = new Live(store, { roots: () => roots, drop: [join(dir, "drop")] });
    expect(live.describe().watching).toBe(3);
    await live.stop();
    expect(live.describe().watching).toBe(0);
    store.close();
  });
});

describe("what changed", () => {
  test("posts waiting for the person: from agents, not opened or archived, newer than their last look", () => {
    const clock = movable();
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: clock.now });
    const events = new StoreEvents(store);
    const told: Attention[] = [];
    events.onAttention((a) => told.push(a));
    expect(events.attention()).toEqual({ new: 0, thread: null, title: null, ohSession: null, bySession: {} });

    const a = post(store, { ohSession: "oh-1", name: "coverage" });
    events.check();
    expect(events.attention()).toEqual({ new: 1, thread: a.thread, title: "Coverage by package", ohSession: "oh-1", bySession: { "oh-1": 1 } });
    post(store, { by: PERSON, title: "My own link" });
    post(store, { kind: "note", title: "The release job reads main", body: "The release job reads main", url: undefined });
    events.check();
    expect(events.attention().new).toBe(1);

    clock.to(60_000);
    const b = post(store, { title: "Flaky tests", url: "https://example.org/flaky", ohSession: "oh-2" });
    events.check();
    expect(events.attention()).toEqual({ new: 2, thread: b.thread, title: "Flaky tests", ohSession: "oh-2", bySession: { "oh-1": 1, "oh-2": 1 } });

    store.posts.mark(b.thread, "opened", clock.now().toISOString());
    events.check();
    expect(events.attention()).toMatchObject({ new: 1, thread: a.thread });

    store.markForYouSeen(clock.now());
    events.check();
    expect(events.attention().new).toBe(0);

    // A new version brings a thread back; archiving takes it away.
    clock.to(120_000);
    post(store, { ohSession: "oh-1", name: "coverage", title: "Coverage by package, again" });
    events.check();
    expect(events.attention()).toMatchObject({ new: 1, thread: a.thread, title: "Coverage by package, again" });
    store.posts.mark(a.thread, "archived", true);
    events.check();
    expect(events.attention().new).toBe(0);

    // Told only when it changed: after the first post, the second, the open, the look, the version, the archive.
    expect(told.map((t) => t.new)).toEqual([1, 2, 1, 0, 1, 0]);
    // Two weeks on, nothing that old is new.
    expect(store.markForYouSeen(new Date(0))).toBe(new Date(NOW.getTime() + 60_000).toISOString());
  });

  test("tells what changed, and nothing when nothing did", () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    const events = new StoreEvents(store);
    const changes: Change[] = [];
    events.onChange((c) => changes.push(c));
    events.check();
    expect(changes).toEqual([]);
    store.save({ url: "https://www.sqlite.org/wal.html", by: PERSON, source: "cli" });
    events.check();
    expect(changes.at(-1)).toEqual({ links: true, posts: false });
    post(store);
    events.check();
    expect(changes.at(-1)?.posts).toBe(true);
    store.mark(key("https://www.sqlite.org/wal.html"), "archived", true);
    events.check();
    expect(changes.at(-1)).toEqual({ links: true, posts: true });
    const told = changes.length;
    events.check();
    expect(changes.length).toBe(told);
  });

  test("another program's change shows, even one that only removed rows", () => {
    const path = join(scratch(), "store", "sponge.sqlite");
    const store = new LinksStore(path, OWNER, { now: () => NOW });
    const events = new StoreEvents(store);
    const changes: Change[] = [];
    events.onChange((c) => changes.push(c));
    const other = new LinksStore(path, OWNER, { now: () => NOW });
    post(other, { ohSession: "oh-3" });
    events.check();
    expect(changes.at(-1)?.posts).toBe(true);
    expect(events.attention()).toMatchObject({ new: 1, ohSession: "oh-3" });
    other.db.query("DELETE FROM sessions").run();
    events.check();
    expect(changes.at(-1)).toEqual({ links: true, posts: true });
    other.close();
  });

  test("links derived again show once this program's upkeep ends, though no row was added or removed", () => {
    const path = join(scratch(), "store", "sponge.sqlite");
    const first = new LinksStore(path, OWNER, { now: () => NOW });
    first.save({ url: "https://github.com/demo-owner/app/pull/42", by: CLAUDE, source: "cli" });
    // Derived by other settings, as a program that read them leaves the store.
    first.db.query("UPDATE meta SET value = 'other rules' WHERE name = 'rules'").run();
    first.close();
    const store = new LinksStore(path, OWNER, { now: () => NOW, upkeepAtOpenMs: 0 });
    expect(store.upkeepDue()).toBe(true);
    const events = new StoreEvents(store);
    const changes: Change[] = [];
    events.onChange((c) => changes.push(c));
    store.upkeep();
    events.check();
    expect(changes).toEqual([{ links: true, posts: true }]);
    events.check();
    expect(changes.length).toBe(1);
  });

  test("an agent's request to show a post counts only while it is fresh, and only once", () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    post(store, { open: true, title: "Before Sponge was serving" });
    const events = new StoreEvents(store);
    const asked: TabRequest[] = [];
    events.onTab((o) => asked.push(o));
    const a = post(store, { open: true, ohSession: "oh-1", url: "https://example.org/a", title: "Open me" });
    post(store, { title: "Not asked to open" });
    post(store, { open: true, at: new Date(NOW.getTime() - 10 * 60_000).toISOString(), title: "Handed in late" });
    events.check();
    events.check();
    expect(asked).toEqual([{ what: "open", thread: a.thread, post: a.id, kind: "link", title: "Open me", url: "https://example.org/a", ohSession: "oh-1", session: "session-a", at: NOW.toISOString() }]);
  });

  test("a reader that starts now still has the asks of the last two minutes, oldest first, and sends them once", () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    post(store, { open: true, at: new Date(NOW.getTime() - 3 * 60_000).toISOString(), title: "Too old" });
    const first = post(store, { open: true, ohSession: "oh-1", at: new Date(NOW.getTime() - 90_000).toISOString(), title: "Got OH to start Sponge" });
    post(store, { title: "Not asked to open" });
    const second = post(store, { open: true, ohSession: "oh-2", url: "https://example.org/b", title: "Asked while Sponge started again" });
    const events = new StoreEvents(store);
    const asked: TabRequest[] = [];
    events.onTab((o) => asked.push(o));
    expect(events.recentRequests().map((r) => [r.what, r.thread, r.title, r.ohSession])).toEqual([
      ["open", first.thread, "Got OH to start Sponge", "oh-1"],
      ["open", second.thread, "Asked while Sponge started again", "oh-2"],
    ]);
    events.check();
    expect(asked).toEqual([]);
    const third = post(store, { open: true, ohSession: "oh-1", title: "Asked after" });
    events.check();
    expect(asked.map((r) => r.thread)).toEqual([third.thread]);
    expect(events.recentRequests().map((r) => r.thread)).toEqual([first.thread, second.thread]);
  });

  test("asks to open and close a tab come from any program, name the newest version, and reload no list", () => {
    const path = join(scratch(), "store", "sponge.sqlite");
    const store = new LinksStore(path, OWNER, { now: () => NOW });
    const data = new TextEncoder().encode("<p>Coverage</p>");
    const files = [{ path: "index.html", bytes: data.byteLength, sha256: new Bun.CryptoHasher("sha256").update(data).digest("hex") }];
    const filePost = (title: string, at = NOW) => {
      const input: PostInput = { id: newId(), at: at.toISOString(), by: CLAUDE, session: "session-a", kind: "file", title, files, name: "coverage", scope: "github.com/acme/widgets", place: "acme/widgets" };
      return { id: input.id, ...store.posts.add(input, "cli", () => data) };
    };
    const first = filePost("Coverage, first", new Date(NOW.getTime() - 60_000));
    const events = new StoreEvents(store, { filesAddress: (p) => `http://127.0.0.1:1/${p.id}/` });
    const changes: Change[] = [];
    const asked: TabRequest[] = [];
    events.onChange((c) => changes.push(c));
    events.onTab((o) => asked.push(o));
    const second = filePost("Coverage, second");
    events.check();
    expect(second.thread).toBe(first.thread);
    changes.length = 0;
    const other = new LinksStore(path, OWNER, { now: () => NOW });
    const ask = (what: "open" | "close", at = NOW) =>
      other.posts.recordUse({ id: newId(), at: at.toISOString(), what, by: CODEX, session: "codex-1", ohSession: "oh-2", post: first.thread });
    ask("open");
    other.posts.recordUse({ id: newId(), at: NOW.toISOString(), what: "brief", by: CODEX, session: "codex-1", scope: "github.com/acme/widgets", shown: 3 });
    ask("close");
    ask("open", new Date(NOW.getTime() - 3 * 60_000));
    events.check();
    expect(asked.map((r) => [r.what, r.post, r.title, r.url, r.ohSession])).toEqual([
      ["open", second.id, "Coverage, second", `http://127.0.0.1:1/${second.id}/`, "oh-2"],
      ["close", second.id, "Coverage, second", `http://127.0.0.1:1/${second.id}/`, "oh-2"],
    ]);
    // A read or an ask changes no list the page shows.
    expect(changes).toEqual([]);
    other.close();
  });
});

/** Server-sent events, a message at a time. */
function stream(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let pending: ReturnType<typeof reader.read> | null = null;
  return {
    /** The next message, or null when none comes within `ms`. */
    async next(ms = 2000): Promise<string | null> {
      const deadline = Date.now() + ms;
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          return message;
        }
        const left = deadline - Date.now();
        if (left <= 0) return null;
        pending ??= reader.read();
        const got = await Promise.race([pending, Bun.sleep(left).then(() => null)]);
        if (!got) return null;
        pending = null;
        if (got.done) return null;
        buffer += decoder.decode(got.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

const data = (message: string | null) => JSON.parse(message!.split("\n").find((l) => l.startsWith("data: "))!.slice(6));

describe("the page's stream", () => {
  const page = { "index.html": new TextEncoder().encode("<!doctype html><title>t</title>") };

  test("says what changed: posts at once, links at most every 5 seconds", async () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    const served = await serveLinks(store, { assets: page, live: false });
    const response = await fetch(`${served.url}api/events`);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const events = stream(response.body!);
    try {
      expect(await events.next()).toBe("retry: 2000");
      expect(await events.next()).toBe('event: attention\ndata: {"new":0}');
      store.save({ url: "https://www.sqlite.org/wal.html", by: PERSON, source: "cli" });
      served.events.check();
      expect(data(await events.next())).toEqual({ links: true, posts: false, new: 0 });
      store.save({ url: "https://bun.sh/docs/api/sqlite", by: PERSON, source: "cli" });
      served.events.check();
      expect(await events.next(300)).toBeNull();
      post(store);
      served.events.check();
      expect(data(await events.next())).toEqual({ links: false, posts: true, new: 1 });
    } finally {
      await events.cancel();
      await served.close();
    }
  });

  test("opens with how many posts wait for the person", async () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    post(store);
    const served = await serveLinks(store, { assets: page, live: false });
    const events = stream((await fetch(`${served.url}api/events`)).body!);
    try {
      expect(await events.next()).toBe("retry: 2000");
      expect(await events.next()).toBe('event: attention\ndata: {"new":1}');
      expect(await events.next(300)).toBeNull();
    } finally {
      await events.cancel();
      await served.close();
    }
  });

  test("a change made from the page reaches it at once", async () => {
    const store = new LinksStore(join(scratch(), "store", "sponge.sqlite"), OWNER, { now: () => NOW });
    const served = await serveLinks(store, { assets: page, live: false });
    const events = stream((await fetch(`${served.url}api/events`)).body!);
    try {
      expect(await events.next()).toBe("retry: 2000");
      expect(await events.next()).toBe('event: attention\ndata: {"new":0}');
      const saved = await fetch(`${served.url}api/save`, {
        method: "POST",
        headers: { Origin: `http://127.0.0.1:${served.port}`, "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://www.sqlite.org/wal.html" }),
      });
      expect(saved.status).toBe(200);
      expect(data(await events.next())).toEqual({ links: true, posts: false, new: 0 });
    } finally {
      await events.cancel();
      await served.close();
    }
  });
});

describe("serve --json", () => {
  test("prints the address, then what waits for the person and what an agent asked to show", async () => {
    const dir = scratch();
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "transcripts"));
    writeFileSync(join(dir, "sponge.json"), JSON.stringify({ owner: OWNER, trial: { start: new Date().toISOString().slice(0, 10) } }));
    const env = (agent: boolean): Record<string, string> => ({
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"),
      OH_SPONGE_CONFIG: join(dir, "sponge.json"),
      OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"),
      OH_SPONGE_DROP: join(dir, "drop"),
      ...(agent ? { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "cli-session", OH_SESSION_ID: "oh-7" } : {}),
    });
    const cli = join(import.meta.dir, "..", "src", "cli.ts");
    const sponge = (...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, cli, ...args], { env: env(true), cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`oh-sponge ${args[0]} failed: ${r.stderr.toString()}`);
      return r.stdout.toString();
    };
    sponge("post", "https://example.org/before", "--title", "Posted before Sponge started", "--why", "Its ask started Sponge", "--open");
    const serve = Bun.spawn([process.execPath, cli, "serve", "--json"], { env: env(false), cwd: dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const reader = serve.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const nextLine = async (ms = 3000): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + ms;
      let pending: ReturnType<typeof reader.read> | null = null;
      for (;;) {
        const end = buffer.indexOf("\n");
        if (end !== -1) {
          const text = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          return JSON.parse(text);
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`no line within ${ms} ms: ${await new Response(serve.stderr).text()}`);
        pending ??= reader.read();
        const got = await Promise.race([pending, Bun.sleep(left).then(() => null)]);
        if (!got) continue;
        pending = null;
        if (got.done) throw new Error("serve stopped");
        buffer += decoder.decode(got.value, { stream: true });
      }
    };
    try {
      const address = await nextLine(20_000);
      expect(String(address.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
      expect(String(address.files)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(address.files).not.toBe(new URL(String(address.url)).origin);
      // The post whose `--open` came just before Sponge started is asked for again.
      expect(await nextLine()).toMatchObject({ event: "attention", new: 1, title: "Posted before Sponge started", ohSession: "oh-7", bySession: { "oh-7": 1 } });
      expect(await nextLine()).toMatchObject({ event: "open", kind: "link", title: "Posted before Sponge started", url: "https://example.org/before", ohSession: "oh-7" });

      sponge("post", "https://example.org/coverage", "--title", "Coverage by package", "--why", "You asked which packages lack tests", "--open");
      const told = [await nextLine(), await nextLine()];
      expect(told[0]).toMatchObject({ event: "open", kind: "link", title: "Coverage by package", url: "https://example.org/coverage", ohSession: "oh-7", session: "cli-session" });
      expect(told[1]).toMatchObject({ event: "attention", new: 2, title: "Coverage by package", ohSession: "oh-7", bySession: { "oh-7": 2 } });
      // OH never loads an address elsewhere on an agent's ask, and the session is told the person's click opens it.
      const link = (JSON.parse(sponge("posts", "--json")) as { ref: string; title: string }[]).find((p) => p.title === "Coverage by package");
      expect(sponge("open", String(link?.ref))).toContain("The person can follow the external address from that tab.");
      expect(await nextLine()).toMatchObject({ event: "open", kind: "link", title: "Coverage by package", url: "https://example.org/coverage" });

      // A file post opens from the viewer, on its own port.
      writeFileSync(join(dir, "report.html"), "<!doctype html><title>Report</title><p>Three packages fell under 80%.</p>");
      const made = JSON.parse(sponge("post", join(dir, "report.html"), "--as", "report", "--title", "Coverage report", "--why", "You asked for the numbers", "--json"));
      expect(made).toMatchObject({ link: `oh-computer://board/post/${made.thread}`, markdown: `[Coverage report](oh-computer://board/post/${made.thread})` });
      expect(sponge("show", made.link)).toContain(made.markdown);
      expect(await nextLine()).toMatchObject({ event: "attention", new: 3 });
      expect(sponge("open", "report")).toContain("“Coverage report” in this session’s Board drawer.");
      const opened = await nextLine();
      expect(opened).toMatchObject({ event: "open", kind: "file", title: "Coverage report", ohSession: "oh-7" });
      expect(String(opened.url)).toStartWith(`${address.files}/`);
      expect(String(opened.url)).toEndWith("/report.html");
      const page = await fetch(String(opened.url));
      expect(await page.text()).toContain("Three packages fell under 80%.");
      expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
      expect(sponge("close", "report")).toStartWith("Asked OH to close “Coverage report”.");
      expect(await nextLine()).toMatchObject({ event: "close", kind: "file", title: "Coverage report", url: opened.url });

      for (const action of ["show", "focus", "hide"]) {
        expect(JSON.parse(sponge("panel", action, "--json"))).toEqual({ action, ohSession: "oh-7", handedIn: false });
        const request = await nextLine();
        expect(request).toMatchObject({ event: "panel", action, ohSession: "oh-7", session: "cli-session" });
        expect(request).not.toHaveProperty("thread");
        expect(request).not.toHaveProperty("url");
      }
      for (const [action, target] of [["open", made.link], ["focus", "report"], ["close", made.thread]] as const) {
        sponge("panel", action, target);
        expect(await nextLine()).toMatchObject({ event: "panel", action, thread: made.thread, post: made.id, kind: "file", title: "Coverage report", url: opened.url, ohSession: "oh-7", session: "cli-session" });
      }
      const detached = Bun.spawnSync([process.execPath, cli, "panel", "hide"], { env: env(false), cwd: dir, stderr: "pipe" });
      expect(detached.exitCode).toBe(1);
      expect(detached.stderr.toString()).toContain("inside an OH session");
      expect(() => sponge("panel", "hide", "report")).toThrow("takes no post");
      expect(() => sponge("panel", "open")).toThrow("needs a post");

      // A page on another machine waits for the person's click like a link, and one on this Mac shows in a tab.
      const ref = (title: string) => String((JSON.parse(sponge("posts", "--json")) as { ref: string; title: string }[]).find((p) => p.title === title)?.ref);
      sponge("post", "http://192.168.1.20:8080/", "--title", "Board on the build box", "--why", "You asked where the board runs");
      expect(await nextLine()).toMatchObject({ event: "attention", new: 4 });
      expect(sponge("open", ref("Board on the build box"))).toContain("The person can follow the external address from that tab.");
      expect(await nextLine()).toMatchObject({ event: "open", kind: "page", url: "http://192.168.1.20:8080/" });
      const preview = sponge("post", "http://127.0.0.1:4173/", "--title", "Preview of the fix", "--why", "You asked to try it");
      expect(preview).toMatch(/\[Preview of the fix\]\(oh-computer:\/\/board\/post\/[0-9a-f]{16}\)\n$/);
      expect(await nextLine()).toMatchObject({ event: "attention", new: 5 });
      expect(sponge("open", ref("Preview of the fix"))).toContain("“Preview of the fix” in this session’s Board drawer.");
      expect(await nextLine()).toMatchObject({ event: "open", kind: "page", url: "http://127.0.0.1:4173/" });
    } finally {
      serve.stdin.end();
    }
    expect(await serve.exited).toBe(0);
  }, 40_000);
});
