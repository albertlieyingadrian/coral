/**
 * For you, and the page's calls for posts and notes: which posts and links each section holds,
 * what counts as new, what the person's actions record, and that each query reads only its index.
 * Every store, address and session here is made up.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { stampAt } from "@hraness/coral/hlc";
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { StoreEvents } from "../src/events.ts";
import { recordFeedback } from "../src/feedback.ts";
import { COMING_UP_SQL, FOR_YOU, FROM_YOU_SQL, forYou } from "../src/foryou.ts";
import { composeBrief, formatBrief } from "../src/post-commands.ts";
import { checkPost, type PostInput } from "../src/posts.ts";
import { linksApi } from "../src/server.ts";
import { snippetMarkdown } from "@hraness/coral/markdown";
import { LinksStore } from "../src/store.ts";
import type { Principal, Relation } from "../src/types.ts";
import { canonicalize } from "../src/url.ts";
import { OWNER, tempDir } from "./fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const DAY = 864e5;
const HOUR = 36e5;
const NOW = new Date(Date.UTC(2026, 10, 20, 12, 0, 0));
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const SCOPE = "github.com/acme/widgets";
const CLAUDE: Principal = { kind: "agent", provider: "anthropic", app: "claude-code" };
const SUBAGENT: Principal = { ...CLAUDE, subagent: true };
const HUMAN: Principal = { kind: "human", app: "claude-code" };

/** A store whose clock a test can move. */
function storeAt(): { store: LinksStore; to(ms: number): void } {
  const d = realpathSync(tempDir("sponge-foryou-"));
  dirs.push(d);
  let ms = NOW.getTime();
  const store = new LinksStore(join(d, "store", "sponge.sqlite"), OWNER, { now: () => new Date(ms) });
  return { store, to: (offset) => void (ms = NOW.getTime() + offset) };
}

/** A post as `oh-sponge post` makes one, from a session in OH. */
function post(store: LinksStore, over: Partial<PostInput> & { ago?: number } = {}): string {
  const { ago: before = HOUR, ...rest } = over;
  const id = randomBytes(8).toString("hex");
  const input = checkPost({
    id, at: ago(before), by: CLAUDE, session: "session-a", ohSession: "oh-1", kind: "link",
    title: "Coverage by package", url: `https://example.com/coverage/${id}`, scope: SCOPE, place: "acme/widgets", ...rest,
  });
  return store.posts.add(input, "cli").thread;
}

let n = 0;
/** One sighting, as an export line: who did what with an address, how long ago, in which session. */
function seen(url: string, o: { ago: number; relation?: Relation; by?: Principal; session?: string; note?: string }): string {
  const c = canonicalize(url)!;
  return JSON.stringify({
    t: "sighting", id: `s${n++}`, key: c.key, url: c.url, at: ago(o.ago), relation: o.relation ?? "sent", by: o.by ?? HUMAN, source: "claude",
    session: o.session ?? "session-1", project: "/work/widgets", device: "test-device", note: o.note ?? null, secret: false, action: false,
  });
}
const keyOf = (url: string) => canonicalize(url)!.key;
const titles = (items: { title: string }[]) => items.map((i) => i.title);

test("Board excerpts format links without loading images or retaining unsafe destinations", () => {
  const html = snippetMarkdown("**Result** [report](https://example.org/report) ![chart](https://example.org/chart.png) [bad](javascript:alert(1))");
  expect(snippetMarkdown("[open](oh-computer://workspace/settings)")).toContain('href="oh-computer://workspace/settings"');
  expect(snippetMarkdown("[unknown](oh-computer://workspace/delete)")).not.toContain("href=");
  expect(html).toContain("<strong>Result</strong>");
  expect(html).toContain('href="https://example.org/report"');
  expect(html).toContain("chart");
  expect(html).not.toContain("<img");
  expect(html).not.toContain('href="javascript:');
});

describe("Posted to you", () => {
  test("one card keeps the history of repeated shares and leaves older post links usable", () => {
    const { store } = storeAt();
    try {
      const url = "https://sqlite.org/docs/";
      const original = post(store, { title: "First share", why: "From the first session", url, ago: DAY });
      const latest = post(store, { title: "Latest share", why: "From the follow-up", url: "http://www.sqlite.org/docs?utm_source=chat#intro",
        ago: HOUR, scope: "github.com/acme/other", ohSession: "oh-other" });
      store.importLines([seen(url, { ago: 2 * HOUR })]);

      const cards = store.posts.list({ kinds: ["link"] });
      expect(cards.map((p) => [p.thread, p.shares])).toEqual([[latest, 2]]);
      expect(store.posts.count({ kinds: ["link"] })).toBe(1);
      expect(store.posts.view(original)?.title).toBe("First share");
      expect(store.posts.shareThread("link", url, latest)).toBe(original);
      expect(store.posts.list({ scope: SCOPE }).map((p) => p.thread)).toEqual([original]);
      expect(store.posts.list({ words: ["first session"] }).map((p) => p.thread)).toEqual([original]);
      const selected = forYou(store, { now: NOW, ohSession: "oh-1" });
      expect(selected.posted.items.map((p) => p.thread)).toEqual([original]);
      expect(selected.newest).toBe(ago(HOUR));
      expect(store.posts.linkShares(cards[0]!).map((s) => s.why)).toEqual(["From the follow-up", "From the first session"]);
      const home = forYou(store, { now: NOW });
      expect(home.posted.items.map((p) => p.thread)).toEqual([latest]);
      expect(home.new).toBe(1);
      expect(home.fromYou.items).toEqual([]);

      store.posts.mark(original, "opened", NOW.toISOString());
      expect(forYou(store, { now: NOW }).new).toBe(0);

      store.posts.mark(original, "pinned", true);
      expect(store.posts.list({ kinds: ["link"] }).map((p) => [p.thread, p.pinned])).toEqual([[latest, true]]);
      store.posts.mark(original, "pinned", false);

      store.posts.mark(latest, "archived", true);
      expect(store.posts.list({ kinds: ["link"] })).toEqual([]);
      expect(store.posts.list({ kinds: ["link"], archived: true }).map((p) => p.thread)).toEqual([latest]);
      store.prune({ now: new Date(NOW.getTime() + 31 * DAY) });
      expect(store.posts.list({ kinds: ["link"] })).toEqual([]);
    } finally { store.close(); }
  });

  test("uses an active permalink after archive and opens the new share's own address", () => {
    const { store, to } = storeAt();
    try {
      const url = "https://example.com/checklist";
      const first = post(store, { url: url + "#first" });
      store.posts.mark(first, "archived", true, { id: first + "-archive", stamp: stampAt(NOW.getTime(), store.device.id) });
      to(2 * HOUR);
      const next = post(store, { url: url + "#next", ago: -HOUR, open: true });
      const explicit = post(store, { url: url + "#explicit", ago: -90 * 60_000, open: true });
      expect(store.posts.shareThread("link", url, explicit)).toBe(next);
      expect(store.posts.view(next)?.archived).toBe(false);
      expect(store.posts.view(explicit)?.url).toBe(url + "#explicit");
      expect(store.db.query("SELECT post FROM uses WHERE what='open' ORDER BY at").all()).toEqual([
        { post: next }, { post: explicit },
      ]);
    } finally { store.close(); }
  });

  test("read state and another share's custom title stay with the original URL", () => {
    const { store, to } = storeAt();
    try {
      const url = "https://example.com/first";
      const first = post(store, { url });
      const named = post(store, { name: "release", url, ago: 30 * 60_000 });
      store.posts.mark(first, "title", "A local title");
      expect(store.posts.mark(named, "opened", NOW.toISOString())).toBe(true);
      expect(forYou(store, { now: NOW }).new).toBe(0);
      to(5 * 60_000);
      const updated = post(store, { name: "release", title: "Second release", url: "https://example.com/second", ago: -60_000 });
      expect(updated).toBe(named);
      expect(store.posts.view(named)).toMatchObject({ title: "Second release", openedAt: null });
      expect(forYou(store, { now: store.now() }).new).toBe(1);
      expect(store.posts.mark(named, "opened", store.now().toISOString())).toBe(true);
      expect(forYou(store, { now: store.now() }).new).toBe(0);
    } finally { store.close(); }
  });

  test("posts from the last 14 days, newest first, without notes or archived ones", () => {
    const { store } = storeAt();
    try {
      post(store, { title: "Newest", ago: HOUR });
      post(store, { title: "Yesterday", ago: DAY });
      post(store, { title: "Last week", ago: 7 * DAY, kind: "page", url: "http://127.0.0.1:5173/" });
      post(store, { title: "Too old", ago: 15 * DAY });
      post(store, { title: "A note", kind: "note", body: "The release job reads the site from main." });
      store.posts.mark(post(store, { title: "Archived", ago: 2 * HOUR }), "archived", true);
      const f = forYou(store, { now: NOW });
      expect(titles(f.posted.items)).toEqual(["Newest", "Yesterday", "Last week"]);
      expect(f.posted.more).toBe(0);
    } finally {
      store.close();
    }
  });

  test("the selected OH session's posts come first", () => {
    const { store } = storeAt();
    try {
      post(store, { title: "From oh-1", ago: HOUR, ohSession: "oh-1" });
      post(store, { title: "From oh-2", ago: 3 * HOUR, ohSession: "oh-2" });
      post(store, { title: "Older from oh-2", ago: 2 * DAY, ohSession: "oh-2" });
      post(store, { title: "Outside OH", ago: 2 * HOUR, ohSession: undefined });
      expect(titles(forYou(store, { now: NOW, ohSession: "oh-2" }).posted.items)).toEqual(["From oh-2", "Older from oh-2", "From oh-1", "Outside OH"]);
      expect(titles(forYou(store, { now: NOW, ohSession: "oh-9" }).posted.items)).toEqual(["From oh-1", "Outside OH", "From oh-2", "Older from oh-2"]);
    } finally {
      store.close();
    }
  });

  test("a post is new until the person looks at For you after it arrived, or opens it", () => {
    const { store, to } = storeAt();
    try {
      const a = post(store, { title: "A", ago: 3 * HOUR, name: "coverage" });
      post(store, { title: "B", ago: 2 * HOUR });
      post(store, { title: "The person's own", ago: HOUR, by: { kind: "human", app: "oh-sponge" } });
      const events = new StoreEvents(store);
      const news = () => Object.fromEntries(forYou(store, { now: store.now() }).posted.items.map((p) => [p.title, p.new]));
      expect(news()).toEqual({ A: true, B: true, "The person's own": false });
      expect(forYou(store, { now: NOW }).new).toBe(2);
      expect(events.attention().new).toBe(2);

      // The page shows the list and sends back the newest post it showed.
      const shown = forYou(store, { now: NOW });
      expect(shown.newest).toBe(ago(HOUR));
      store.markForYouSeen(new Date(shown.newest!));
      expect(news()).toEqual({ A: false, B: false, "The person's own": false });

      // A post that arrives later is new; opening it makes it old.
      to(HOUR);
      const c = post(store, { title: "C", ago: 0 });
      to(2 * HOUR);
      expect(news().C).toBe(true);
      store.posts.mark(c, "opened", store.now().toISOString());
      expect(news().C).toBe(false);

      // A new version of a post the person saw is new again.
      to(3 * HOUR);
      post(store, { title: "A, again", name: "coverage", ago: -3 * HOUR });
      expect(store.posts.view(a)!.versions).toBe(2);
      expect(news()["A, again"]).toBe(true);
      events.check();
      expect(events.attention()).toMatchObject({ new: 1, title: "A, again" });
    } finally {
      store.close();
    }
  });

  test("shows at most 30 and counts the rest", () => {
    const { store } = storeAt();
    try {
      for (let i = 0; i < FOR_YOU.posts + 5; i++) post(store, { title: `Post ${i}`, ago: (i + 1) * HOUR });
      const f = forYou(store, { now: NOW });
      expect(f.posted.items.length).toBe(FOR_YOU.posts);
      expect(f.posted.more).toBe(5);
      expect(f.new).toBe(FOR_YOU.posts + 5);
    } finally {
      store.close();
    }
  });
});

describe("From you", () => {
  test("links the person sent or saved in the last 30 days that they have not opened, newest first", () => {
    const { store } = storeAt();
    try {
      store.importLines([
        JSON.stringify({ t: "session", id: "session-1", source: "claude", title: "Fix the release job", title_final: 1, device: "test-device" }),
        seen("https://blog.acme-research.dev/sent", { ago: 5 * DAY }),
        seen("https://blog.acme-research.dev/saved", { ago: DAY, relation: "saved", note: "for the weekend" }),
        seen("https://blog.acme-research.dev/long-ago", { ago: 40 * DAY }),
        seen("https://github.com/demo-owner/app/pull/7", { ago: 2 * DAY }),
        seen("https://github.com/demo-owner/app/pull/8", { ago: 2 * DAY, relation: "saved" }),
        seen("https://blog.acme-research.dev/opened", { ago: 3 * DAY }),
        seen("https://blog.acme-research.dev/read", { ago: 3 * DAY }),
        seen("https://blog.acme-research.dev/archived", { ago: 3 * DAY }),
        seen("https://blog.acme-research.dev/agents-only", { ago: 3 * DAY, by: CLAUDE }),
        seen("https://blog.acme-research.dev/sent-then-agents", { ago: 4 * DAY }),
        seen("https://blog.acme-research.dev/sent-then-agents", { ago: HOUR, by: CLAUDE, session: "session-2" }),
      ]);
      recordFeedback(store, { verdict: "opened", keys: [keyOf("https://blog.acme-research.dev/opened")], by: { kind: "human", app: "panel" } });
      store.mark(keyOf("https://blog.acme-research.dev/read"), "read", ago(HOUR));
      store.mark(keyOf("https://blog.acme-research.dev/archived"), "archived", true);
      const f = forYou(store, { now: NOW });
      expect(f.fromYou.items.map((l) => l.url)).toEqual([
        "https://blog.acme-research.dev/saved",
        "https://github.com/demo-owner/app/pull/8",
        "https://blog.acme-research.dev/sent-then-agents",
        "https://blog.acme-research.dev/sent",
      ]);
      expect(f.fromYou.items[0]).toMatchObject({ saved: true, note: "for the weekend", sessionTitle: "Fix the release job", at: ago(DAY) });
      expect(f.fromYou.items[3]).toMatchObject({ saved: false, at: ago(5 * DAY) });
      // When it was last the person's: an agent sending it again later does not move it.
      expect(f.fromYou.items[2]!.at).toBe(ago(4 * DAY));
    } finally {
      store.close();
    }
  });

  test("an opened link stays opened whenever it was opened", () => {
    const { store, to } = storeAt();
    try {
      recordFeedback(store, { verdict: "opened", keys: [keyOf("https://blog.acme-research.dev/again")], by: { kind: "human", app: "panel" }, at: ago(60 * DAY) });
      store.importLines([seen("https://blog.acme-research.dev/again", { ago: DAY })]);
      to(0);
      expect(forYou(store, { now: NOW }).fromYou.items).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("shows at most 20 and counts the rest", () => {
    const { store } = storeAt();
    try {
      store.importLines(Array.from({ length: FOR_YOU.links + 3 }, (_, i) => seen(`https://blog.acme-research.dev/${i}`, { ago: (i + 1) * HOUR })));
      const f = forYou(store, { now: NOW });
      expect(f.fromYou.items.length).toBe(FOR_YOU.links);
      expect(f.fromYou.more).toBe(3);
      expect(f.fromYou.items[0]!.url).toBe("https://blog.acme-research.dev/0");
    } finally {
      store.close();
    }
  });
});

describe("Keeps coming up", () => {
  test("links agents sent in three or more sessions within 14 days, most sessions first", () => {
    const { store } = storeAt();
    try {
      const sent = (url: string, sessions: string[], o: { ago?: number; by?: Principal; relation?: Relation } = {}) =>
        sessions.map((session, i) => seen(url, { ago: (o.ago ?? DAY) + i * HOUR, by: o.by ?? CLAUDE, relation: o.relation ?? "sent", session }));
      store.importLines([
        ...sent("https://blog.acme-research.dev/three", ["a", "b", "c"]),
        ...sent("https://blog.acme-research.dev/four", ["a", "b", "c", "d"], { ago: 2 * DAY }),
        ...sent("https://blog.acme-research.dev/two", ["a", "b", "b"]),
        ...sent("https://blog.acme-research.dev/one-old", ["a", "b"]),
        ...sent("https://blog.acme-research.dev/one-old", ["c"], { ago: 20 * DAY }),
        ...sent("https://blog.acme-research.dev/subagents", ["a", "b", "c"], { by: SUBAGENT }),
        ...sent("https://blog.acme-research.dev/mentioned", ["a", "b", "c"], { relation: "mentioned" }),
        ...sent("https://github.com/demo-owner/app/pull/9", ["a", "b", "c"]),
        ...sent("https://blog.acme-research.dev/also-yours", ["a", "b", "c"]),
        seen("https://blog.acme-research.dev/also-yours", { ago: 10 * DAY }),
        ...sent("https://blog.acme-research.dev/opened", ["a", "b", "c"]),
      ]);
      recordFeedback(store, { verdict: "opened", keys: [keyOf("https://blog.acme-research.dev/opened")], by: { kind: "human", app: "panel" } });
      const f = forYou(store, { now: NOW });
      expect(f.comingUp.items.map((l) => [l.url, l.sessions])).toEqual([
        ["https://blog.acme-research.dev/four", 4],
        ["https://blog.acme-research.dev/three", 3],
      ]);
      expect(f.comingUp.items[1]!.at).toBe(ago(DAY));
      expect(f.fromYou.items.map((l) => l.url)).toEqual(["https://blog.acme-research.dev/also-yours"]);
    } finally {
      store.close();
    }
  });
});

describe("each query reads only its indexes", () => {
  /** The query's plan, and its lines that read sightings or feedback (`f`). */
  function plan(sql: string, ...args: (string | number)[]): { lines: string[]; reads: string[] } {
    const { store } = storeAt();
    try {
      const lines = (store.db.query(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail);
      return { lines, reads: lines.filter((d) => /^(SCAN|SEARCH) (sightings|feedback|f)\b/.test(d)) };
    } finally {
      store.close();
    }
  }
  const OPENED_READ = "SEARCH f USING COVERING INDEX feedback_opened (by_kind=?)";

  test("From you reads the people index, and opened links their own", () => {
    expect(plan(FROM_YOU_SQL, ago(30 * DAY), "[]", 20).reads).toEqual(["SEARCH sightings USING COVERING INDEX sightings_people (at>?)", OPENED_READ]);
  });

  test("Keeps coming up reads the agents' sends, the people index and opened links", () => {
    expect(plan(COMING_UP_SQL, ago(30 * DAY), ago(14 * DAY), 3, "[]", 20).reads.sort()).toEqual(
      [
        "SEARCH sightings USING COVERING INDEX sightings_agent_sends (at>?)",
        "SEARCH sightings USING COVERING INDEX sightings_people (at>?)",
        OPENED_READ,
      ].sort(),
    );
  });
});

describe("the page's calls", () => {
  function caller(store: LinksStore) {
    const api = linksApi(store, new StoreEvents(store));
    return async (method: "GET" | "POST", target: string, body?: unknown): Promise<{ status: number; data: any }> => {
      const url = new URL(`http://127.0.0.1:9${target}`);
      const request = new Request(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "Content-Type": "application/json" } });
      const response = await api(request, url.pathname, url);
      if (!response) return { status: 404, data: null };
      return { status: response.status, data: await response.json() };
    };
  }

  test("For you, with authors' names and what is new, then the person's look", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      post(store, { title: "Pricing page", ohSession: "oh-2" });
      post(store, { title: "Coverage", ago: 2 * HOUR });
      const first = await call("GET", "/api/foryou?session=oh-2");
      expect(first.status).toBe(200);
      expect(first.data.posted.items.map((p: { title: string; who: string; new: boolean }) => [p.title, p.who, p.new])).toEqual([
        ["Pricing page", "Claude", true],
        ["Coverage", "Claude", true],
      ]);
      expect(first.data).toMatchObject({ new: 2, seen: null, newest: ago(HOUR), fromYou: { items: [], more: 0 }, comingUp: { items: [], more: 0 } });

      expect(await call("POST", "/api/seen", { through: first.data.newest })).toEqual({ status: 200, data: { seen: ago(HOUR) } });
      expect((await call("GET", "/api/foryou")).data.new).toBe(0);
      // A later look never moves it back, and a time ahead of the clock counts as now.
      expect((await call("POST", "/api/seen", { through: ago(DAY) })).data.seen).toBe(ago(HOUR));
      expect((await call("POST", "/api/seen", { through: new Date(NOW.getTime() + DAY).toISOString() })).data.seen).toBe(NOW.toISOString());
      expect((await call("POST", "/api/seen", { through: "yesterday" })).status).toBe(400);
    } finally {
      store.close();
    }
  });

  test("one post's newest version, as OH asks for a tab", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      const thread = post(store, { title: "Pricing page" });
      const found = await call("GET", `/api/post?thread=${thread}`);
      expect(found.status).toBe(200);
      expect(found.data.post).toMatchObject({ thread, title: "Pricing page", who: "Claude" });
      expect((await call("GET", "/api/post?thread=0000000000000000")).status).toBe(404);
      expect((await call("GET", "/api/post")).status).toBe(404);
    } finally {
      store.close();
    }
  });

  test("opening, archiving and pinning a post, and undoing it", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      const thread = post(store, { title: "Coverage" });
      const opened = await call("POST", "/api/posts/mark", { thread, field: "opened", value: "1999-01-01T00:00:00Z" });
      expect(opened.data).toMatchObject({ recorded: true, post: { thread, openedAt: NOW.toISOString() } });
      // One open an hour counts once.
      expect((await call("POST", "/api/posts/mark", { thread, field: "opened" })).data.recorded).toBe(false);

      expect((await call("POST", "/api/posts/mark", { thread, field: "archived", value: true })).data.post.archived).toBe(true);
      expect((await call("GET", "/api/posts")).data).toMatchObject({ posts: [], total: 0 });
      expect((await call("GET", "/api/posts?archived=1")).data.posts.map((p: { thread: string }) => p.thread)).toEqual([thread]);
      expect((await call("POST", "/api/posts/mark", { thread, field: "archived", value: false })).data.post.archived).toBe(false);
      expect((await call("POST", "/api/posts/mark", { thread, field: "pinned", value: true })).data.post.pinned).toBe(true);

      expect((await call("POST", "/api/posts/mark", { thread, field: "deleted", value: true })).status).toBe(400);
      expect((await call("POST", "/api/posts/mark", { thread: "0000000000000000", field: "archived", value: true })).status).toBe(400);
    } finally {
      store.close();
    }
  });

  test("posts: search words, kinds, pinned first, and never notes", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      post(store, { title: "Pricing page", kind: "page", url: "http://127.0.0.1:5173/pricing", ago: HOUR });
      const pinned = post(store, { title: "Coverage by package", why: "3 packages fell under 80%", ago: 3 * DAY });
      post(store, { title: "A note", kind: "note", body: "Coverage runs nightly." });
      store.posts.mark(pinned, "pinned", true);
      const titlesOf = async (target: string) => (await call("GET", target)).data.posts.map((p: { title: string }) => p.title);
      expect(await titlesOf("/api/posts")).toEqual(["Coverage by package", "Pricing page"]);
      expect(await titlesOf("/api/posts?q=packages%2080%25")).toEqual(["Coverage by package"]);
      expect(await titlesOf("/api/posts?kind=page")).toEqual(["Pricing page"]);
      expect(await titlesOf("/api/posts?q=nightly")).toEqual([]);
    } finally {
      store.close();
    }
  });

  test("notes: the person adds one for a repository or the whole Mac, and sessions read it in their brief", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      post(store, { kind: "note", title: "Release", body: "The release job reads the site from main.", ohSession: "oh-2" });
      post(store, { kind: "note", title: "Other repo", body: "Gadgets build with make.", scope: "github.com/acme/gadgets", place: "acme/gadgets", ohSession: "oh-3", ago: 2 * HOUR });

      const listed = await call("GET", "/api/notes?session=oh-2");
      expect(listed.data.notes.map((p: { title: string }) => p.title)).toEqual(["Release", "Other repo"]);
      expect(listed.data.places).toEqual([
        { scope: SCOPE, place: "acme/widgets" },
        { scope: "github.com/acme/gadgets", place: "acme/gadgets" },
      ]);
      expect(listed.data.current).toBe(SCOPE);
      expect(listed.data.keep).toEqual({});

      const added = await call("POST", "/api/notes", { text: "Ask before moving coral's pin.\nIt ships inside Oh.app.", scope: SCOPE });
      expect(added.status).toBe(200);
      expect(added.data.note).toMatchObject({ kind: "note", title: "Ask before moving coral's pin.", scope: SCOPE, place: "acme/widgets", who: "You" });
      const mac = await call("POST", "/api/notes", { text: "Builds run through host-run.", scope: null });
      expect(mac.data.note).toMatchObject({ scope: null, place: "this Mac" });

      expect((await call("POST", "/api/notes", { text: "  ", scope: null })).status).toBe(400);
      expect((await call("POST", "/api/notes", { text: "Somewhere else", scope: "github.com/acme/unknown" })).status).toBe(400);
      expect((await call("POST", "/api/notes", { text: "x".repeat(2001), scope: null })).status).toBe(400);

      expect((await call("GET", `/api/notes?scope=${encodeURIComponent(SCOPE)}`)).data.notes.map((p: { title: string }) => p.title)).toEqual([
        "Ask before moving coral's pin.",
        "Release",
      ]);
      expect((await call("GET", "/api/notes?scope=mac")).data.notes.map((p: { title: string }) => p.title)).toEqual(["Builds run through host-run."]);

      const text = formatBrief(composeBrief(store, { scope: SCOPE, name: "acme/widgets" }, NOW), NOW);
      expect(text).toContain("the person: “Ask before moving coral's pin. / It ships inside Oh.app.”");
      expect(text).toContain("the person: “Builds run through host-run.”");

      // Deleting is archiving, so it can be undone, and the brief stops showing it.
      await call("POST", "/api/posts/mark", { thread: added.data.note.thread, field: "archived", value: true });
      expect(formatBrief(composeBrief(store, { scope: SCOPE, name: "acme/widgets" }, NOW), NOW)).not.toContain("coral's pin");
      expect((await call("GET", "/api/notes?archived=1")).data.notes.map((p: { title: string }) => p.title)).toEqual(["Ask before moving coral's pin."]);
    } finally {
      store.close();
    }
  });

  test("a note with a credential in it is kept without the credential", async () => {
    const { store } = storeAt();
    try {
      const call = caller(store);
      const token = `ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`;
      const added = await call("POST", "/api/notes", { text: `The deploy token is ${token}`, scope: null });
      expect(added.status).toBe(200);
      expect(JSON.stringify(added.data)).not.toContain(token);
    } finally {
      store.close();
    }
  });
});
