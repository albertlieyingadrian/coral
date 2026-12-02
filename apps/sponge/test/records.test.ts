import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BadRecordError, putRecord } from "@hraness/coral/drop";
import { getSearch, recordSearch } from "../src/feedback.ts";
import { NewerRecordError, RECORD_FORMAT, applyRecord, newEnvelope, parseRecord, spongeDropFolders, takeIn, waitingCount, waitingSearch, type SpongeRecord } from "../src/records.ts";
import { scrubText } from "../src/scrub.ts";
import { authorName, LinksStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";
import { canonicalize } from "../src/url.ts";
import { OWNER, SECRETS, tempDir } from "./fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A store on the real clock, since a record carries the time it was made, and its drop folder. */
function fresh(): { store: LinksStore; folder: string; folders: string[] } {
  const dir = tempDir("sponge-records-");
  dirs.push(dir);
  const folder = join(dir, "drop");
  return { store: new LinksStore(join(dir, "store", "sponge.sqlite"), OWNER), folder, folders: [folder] };
}

const CODEX: Principal = { kind: "agent", provider: "openai", app: "codex" };
const WAL = "https://www.sqlite.org/wal.html";
const BUN = "https://bun.sh/docs/api/sqlite";
const key = (url: string) => canonicalize(url)!.key;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const envelope = (now = new Date(), by: Principal = CODEX) => newEnvelope(by, "session-a", "/work/demo", now);
const save = (url: string, over: Partial<SpongeRecord> = {}): SpongeRecord => ({ ...envelope(), kind: "save", url, ...over }) as SpongeRecord;
/** Leave a record in the folder as a sandboxed session would. Anything can be left there, so this takes anything. */
const hand = (folder: string, record: object) => putRecord([folder], (record as { id: string }).id, record);
const sightings = (store: LinksStore) =>
  store.db.query("SELECT id, key, url, at, relation, by_json, source, session, project, note, label, secret FROM sightings ORDER BY at, id").all() as Record<string, unknown>[];

describe("a record", () => {
  test("ends the same whether it is applied at once or handed in, apart from where it came from", () => {
    const direct = fresh();
    const sandboxed = fresh();
    const record = save(WAL, { note: "how checkpoints work", title: "Write-ahead logging" });
    applyRecord(direct.store, record);
    hand(sandboxed.folder, record);
    expect(waitingCount(sandboxed.folders)).toBe(1);
    expect(takeIn(sandboxed.store, sandboxed.folders)).toEqual({ taken: 1, refused: 0, left: 0 });
    expect(waitingCount(sandboxed.folders)).toBe(0);

    const [a] = sightings(direct.store);
    const [b] = sightings(sandboxed.store);
    expect(a!.source).toBe("cli");
    expect(b!.source).toBe("drop");
    expect<Record<string, unknown>>({ ...b, source: "cli" }).toEqual(a!);
    expect(a).toMatchObject({ id: `save-${record.id}`, key: key(WAL), relation: "saved", note: "how checkpoints work", label: "Write-ahead logging", session: "session-a", project: "/work/demo", at: record.at });
    expect(sandboxed.store.stats().handedIn).toEqual({ taken: 1, refused: 0, lastRefused: null });
    expect(direct.store.stats().handedIn.taken).toBe(0);
  });

  test("changes nothing when it is applied twice", () => {
    const { store, folder, folders } = fresh();
    const record = save(WAL);
    applyRecord(store, record);
    applyRecord(store, record);
    hand(folder, record);
    takeIn(store, folders);
    hand(folder, record);
    takeIn(store, folders);
    expect(sightings(store).length).toBe(1);
    expect(store.link(key(WAL))!.sightings).toBe(1);
  });

  test("handed in under a person's name is recorded as relayed", () => {
    const { store, folder, folders } = fresh();
    hand(folder, { ...envelope(new Date(), { kind: "human", app: "oh-sponge" }), kind: "save", url: WAL });
    takeIn(store, folders);
    expect(JSON.parse(sightings(store)[0]!.by_json as string)).toEqual({ kind: "human", via: "relay", app: "oh-sponge" });
    // Applied directly, the person's own command keeps their name.
    const direct = fresh();
    applyRecord(direct.store, { ...envelope(new Date(), { kind: "human", app: "oh-sponge" }), kind: "save", url: WAL });
    expect(JSON.parse(sightings(direct.store)[0]!.by_json as string)).toEqual({ kind: "human", app: "oh-sponge" });
  });

  test("never holds a credential, and the link still says one was replaced", () => {
    const { store, folder, folders } = fresh();
    const raw = `https://example.com/report?token=${SECRETS.query}`;
    const c = canonicalize(raw)!;
    expect(c.url).not.toContain(SECRETS.query);
    const path = hand(folder, save(c.url, { secret: c.secret || undefined }));
    expect(Bun.file(join(path, "record.json")).text()).resolves.not.toContain(SECRETS.query);
    takeIn(store, folders);
    const link = store.link(c.key)!;
    expect(link.secret).toBe(1);
    expect(link.url).toBe(c.url);
  });

  test("keeps the credential flag for an address whose stored form no longer shows there was one", () => {
    const { store, folder, folders } = fresh();
    for (const [n, raw] of [`https://user:${SECRETS.password}@example.com/private`, `https://example.com/callback#access_token=${SECRETS.fragment}`].entries()) {
      const c = canonicalize(raw)!;
      expect(c.secret).toBe(true);
      expect(canonicalize(c.url)!.secret).toBe(false); // read again, the stored address looks ordinary
      hand(folder, { ...save(c.url, { secret: true }), id: `${n}`.repeat(16) });
      applyRecord(store, save(`${c.url}?direct=1`, { secret: true }));
      takeIn(store, folders);
      expect(store.link(c.key)!.secret).toBe(1);
      expect(store.link(canonicalize(`${c.url}?direct=1`)!.key)!.secret).toBe(1);
    }
  });

  test("the address a record holds is the same link as the address that was typed", () => {
    for (const raw of [
      WAL, "http://www.Example.com:80/a/b/?utm_source=x&b=2&a=1#part", `https://user:${SECRETS.password}@example.com/private`,
      `https://example.com/cb?code=${SECRETS.query}&state=1`, `https://hooks.slack.com/services/T000/B000/${SECRETS.slackToken}`,
      "https://example.com/a%20b/c?q=two%20words", "http://localhost:3000/x/", `https://example.com/reset-password/${"aB3".repeat(10)}`,
    ]) {
      const c = canonicalize(raw)!;
      expect(canonicalize(c.url)!.key).toBe(c.key);
      expect(canonicalize(c.url)!.url).toBe(c.url);
      expect(canonicalize(c.url)!.action).toBe(c.action);
    }
  });

  test("words are scrubbed before they go in a record, and scrubbing them again changes nothing", () => {
    // The store scrubs what it is given as well, so a record applied directly is scrubbed twice.
    for (const secret of Object.values(SECRETS)) {
      const once = scrubText(`deploy with ${secret} and https://example.com/hook?token=${secret} then Bearer ${secret} or https://user:${secret}@example.com/x`);
      expect(scrubText(once)).toBe(once);
    }
    const once = scrubText(`keys ${SECRETS.anthropic} and ${SECRETS.github}, see https://example.com/cb?code=${SECRETS.query}`);
    for (const secret of [SECRETS.anthropic, SECRETS.github, SECRETS.query]) expect(once).not.toContain(secret);
  });
});

describe("a mark that was handed in", () => {
  const withLink = () => {
    const f = fresh();
    f.store.save({ url: WAL, by: CODEX, source: "cli" });
    return f;
  };
  const mark = (field: "archived" | "title", value: unknown, now = new Date()): SpongeRecord => ({ ...envelope(now), kind: "mark", key: key(WAL), field, value }) as SpongeRecord;

  test("takes effect", () => {
    const { store, folder, folders } = withLink();
    hand(folder, mark("archived", true));
    hand(folder, mark("title", "The WAL page"));
    expect(takeIn(store, folders).taken).toBe(2);
    expect(store.link(key(WAL))).toMatchObject({ archived: 1, custom_title: "The WAL page" });
  });

  test("loses to what the person did after it was made", () => {
    const { store, folder, folders } = withLink();
    const earlier = mark("archived", false, minutesAgo(10));
    store.mark(key(WAL), "archived", true); // the person archives it now, after the agent's record was made
    hand(folder, earlier);
    takeIn(store, folders);
    expect(store.link(key(WAL))!.archived).toBe(1);
  });

  test("wins over what was done before it was made", () => {
    const { store, folder, folders } = withLink();
    store.mark(key(WAL), "archived", true, { id: "earlier", stamp: `${String(Date.now() - 3600_000).padStart(13, "0")}0000-${store.device.id}` });
    hand(folder, mark("archived", false, minutesAgo(1)));
    takeIn(store, folders);
    expect(store.link(key(WAL))!.archived).toBe(0);
  });

  test("is never placed ahead of this Mac's clock", () => {
    const { store, folder, folders } = withLink();
    hand(folder, mark("archived", true, new Date(Date.now() + 2 * 60_000))); // the sandbox's clock ran ahead
    takeIn(store, folders);
    expect(store.link(key(WAL))!.archived).toBe(1);
    store.mark(key(WAL), "archived", false); // the person puts it back straight away
    expect(store.link(key(WAL))!.archived).toBe(0);
  });

  test("loses to what the person does in the same millisecond", () => {
    const { store } = withLink();
    for (let i = 0; i < 50; i++) {
      applyRecord(store, mark("archived", true, new Date(Date.now() + 2 * 60_000)), true);
      store.mark(key(WAL), "archived", false); // microseconds later, so usually within the same millisecond
      expect(store.link(key(WAL))!.archived).toBe(0);
    }
  });

  test("adds one mark however often it is taken in", () => {
    const { store, folder, folders } = withLink();
    const record = mark("archived", true);
    hand(folder, record);
    takeIn(store, folders);
    hand(folder, record);
    takeIn(store, folders);
    expect(store.stats().marks).toBe(1);
  });

  test("is refused for a link the store does not have", () => {
    const { store, folder, folders } = fresh();
    hand(folder, mark("archived", true));
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(store.stats().handedIn.lastRefused).toStartWith("no such link");
    expect(store.stats().marks).toBe(0);
  });
});

describe("a search that ran in a sandbox", () => {
  const searched = (id: string, results: string[], now = new Date()): SpongeRecord => ({ ...envelope(now), kind: "search", search: id, command: "search", query: "wal checkpoints", filters: { view: "reading" }, results }) as SpongeRecord;

  test("is recorded under the id it printed, before the feedback that names it", () => {
    const { store, folder, folders } = fresh();
    store.save({ url: WAL, by: CODEX, source: "cli" });
    const feedback: SpongeRecord = { ...envelope(), kind: "feedback", search: "s234567", verdict: "helped", keys: [key(WAL)], noise: [] };
    hand(folder, feedback);
    const search = searched("s234567", [key(WAL), key(BUN)], minutesAgo(1));
    hand(folder, search);
    // The feedback was dropped first; the search is still applied first.
    utimesSync(join(folder, feedback.id), minutesAgo(5), minutesAgo(5));
    expect(waitingSearch(folders, "s234567")).toMatchObject({ search: "s234567", results: [key(WAL), key(BUN)] });
    expect(waitingSearch(folders, "s765432")).toBeNull();
    expect(takeIn(store, folders)).toEqual({ taken: 2, refused: 0, left: 0 });
    expect(getSearch(store, "s234567")).toMatchObject({ at: search.at, query: "wal checkpoints", command: "search", results: [key(WAL), key(BUN)], by: { kind: "agent", app: "codex", session: "session-a" } });
    expect(store.db.query("SELECT search, verdict, keys FROM feedback").all()).toEqual([{ search: "s234567", verdict: "helped", keys: JSON.stringify([key(WAL)]) }]);
    expect(waitingSearch(folders, "s234567")).toBeNull();
  });

  test("is recorded once", () => {
    const { store, folder, folders } = fresh();
    const record = searched("s234567", []);
    hand(folder, record);
    takeIn(store, folders);
    hand(folder, record);
    expect(takeIn(store, folders)).toEqual({ taken: 1, refused: 0, left: 0 });
    expect(store.stats().searches).toBe(1);
  });

  test("is refused when another search already has its id", () => {
    const { store, folder, folders } = fresh();
    const existing = recordSearch(store, { by: { kind: "agent", app: "claude-code" }, command: "search", query: "something else", filters: {}, results: [] });
    hand(folder, searched(existing, []));
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(getSearch(store, existing)!.query).toBe("something else");
  });
});

describe("taking records in", () => {
  test("refuses and removes what is not a record, and says why", () => {
    const { store, folder, folders } = fresh();
    mkdirSync(join(folder, "1111111111111111"), { recursive: true });
    writeFileSync(join(folder, "1111111111111111", "record.json"), "{ not json");
    hand(folder, { ...save(WAL), id: "2222222222222222", at: new Date(Date.now() - 8 * 864e5).toISOString() });
    hand(folder, { ...save(WAL), id: "3333333333333333", at: new Date(Date.now() + 10 * 60_000).toISOString() });
    hand(folder, { ...save("ftp://example.com/file"), id: "4444444444444444" });
    putRecord([folder], "5555555555555555", { ...save(WAL), id: "6666666666666666" }); // the folder's name is not the record's id
    hand(folder, { ...save(WAL), id: "7777777777777777", note: "x".repeat(8001) });
    hand(folder, { ...save(WAL), id: "8888888888888888", by: { kind: "robot" } });
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 7, left: 0 });
    expect(readdirSync(folder)).toEqual([]);
    expect(sightings(store)).toEqual([]);
    const stats = store.stats().handedIn;
    expect(stats.refused).toBe(7);
    expect(stats.lastRefused).toMatch(/^[a-z ]+ \(\d{4}-/);
  });

  test("leaves a record from a newer build where it is", () => {
    const { store, folder, folders } = fresh();
    hand(folder, { ...save(WAL), id: "1111111111111111", v: RECORD_FORMAT + 1 });
    hand(folder, { ...envelope(), id: "2222222222222222", kind: "app-event", title: "A kind added later" });
    hand(folder, { ...save(BUN), id: "3333333333333333" });
    expect(takeIn(store, folders)).toEqual({ taken: 1, refused: 0, left: 2 });
    expect(readdirSync(folder).sort()).toEqual(["1111111111111111", "2222222222222222"]);
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 0, left: 2 });
    expect(store.stats().handedIn.refused).toBe(0);
  });

  test("takes a limited number in one pass and the rest in the next", () => {
    const { store, folder, folders } = fresh();
    for (let i = 0; i < 5; i++) hand(folder, save(`https://example.com/page-${i}`));
    expect(takeIn(store, folders, { limit: 2 })).toEqual({ taken: 2, refused: 0, left: 3 });
    expect(takeIn(store, folders)).toEqual({ taken: 3, refused: 0, left: 0 });
    expect(store.stats().links).toBe(5);
    expect(store.stats().handedIn.taken).toBe(5);
  });

  test("removes, unread, what waits beyond the most that may wait", () => {
    const { store, folder, folders } = fresh();
    for (let i = 0; i < 5; i++) {
      const record = save(`https://example.com/page-${i}`);
      hand(folder, record);
      utimesSync(join(folder, record.id), minutesAgo(10 - i), minutesAgo(10 - i)); // page-0 was handed in first
    }
    expect(takeIn(store, folders, { maxWaiting: 3 })).toEqual({ taken: 3, refused: 2, left: 0 });
    expect(readdirSync(folder)).toEqual([]);
    expect(["page-0", "page-1", "page-2", "page-3", "page-4"].map((page) => !!store.link(key(`https://example.com/${page}`)))).toEqual([true, true, true, false, false]);
    expect(store.stats().handedIn.lastRefused).toContain("too many records waiting");
  });

  test("does nothing, and makes no folder, when nothing waits", () => {
    const { store, folder, folders } = fresh();
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 0, left: 0 });
    expect(() => readdirSync(folder)).toThrow();
  });

  test("keeps one store's records apart from another's", () => {
    const a = spongeDropFolders("/somewhere/a/sponge.sqlite", {});
    const b = spongeDropFolders("/somewhere/b/sponge.sqlite", {});
    expect(a.length).toBeGreaterThan(0);
    for (const folder of a) expect(b).not.toContain(folder);
    expect(spongeDropFolders("/somewhere/a/sponge.sqlite", { OH_SPONGE_DROP: "/tmp/named" })).toEqual(["/tmp/named"]);
  });
});

describe("checking a record", () => {
  const now = new Date();
  const base = { ...newEnvelope(CODEX, "session-a", "/work/demo", now), kind: "save", url: WAL };

  test("keeps only the fields a record has", () => {
    const parsed = parseRecord({ ...base, extra: "ignored", by: { ...CODEX, admin: true }, secret: "yes" }, now);
    expect(parsed).toEqual({ v: 1, id: base.id, at: base.at, by: { kind: "agent", provider: "openai", app: "codex", model: undefined, subagent: undefined, via: undefined }, session: "session-a", project: "/work/demo", kind: "save", url: WAL, secret: undefined, note: undefined, title: undefined });
  });

  test("refuses what can never be accepted", () => {
    const refused = (over: object) => expect(() => parseRecord({ ...base, ...over }, now)).toThrow(BadRecordError);
    refused({ id: "short" });
    refused({ id: "ABCDEF0123456789" });
    refused({ at: "yesterday" });
    refused({ at: 5 });
    refused({ v: undefined });
    refused({ v: 0 });
    refused({ v: "1" });
    refused({ by: undefined });
    refused({ by: { kind: "agent", app: "x".repeat(61) } });
    refused({ url: 7 });
    refused({ url: "x".repeat(8001) });
    refused({ session: { id: 1 } });
    refused({ kind: 7 });
    refused({ kind: "mark", key: WAL, field: "archived", value: "yes" });
    refused({ kind: "mark", key: WAL, field: "owner", value: true });
    refused({ kind: "mark", key: WAL, field: "read", value: "not a time" });
    refused({ kind: "search", search: "nope", command: "search", query: "", results: [] });
    refused({ kind: "search", search: "s234567", command: "page", query: "", results: [] });
    refused({ kind: "search", search: "s234567", command: "search", query: "", results: Array(201).fill("k") });
    refused({ kind: "feedback", verdict: "opened", keys: [], noise: [] });
    refused({ kind: "feedback", verdict: "helped", search: "S234567", keys: [], noise: [] });
    expect(() => parseRecord(null, now)).toThrow(BadRecordError);
    expect(() => parseRecord("text", now)).toThrow(BadRecordError);
  });

  test("tells a newer build's record from a bad one", () => {
    expect(() => parseRecord({ ...base, v: 2 }, now)).toThrow(NewerRecordError);
    expect(() => parseRecord({ ...base, kind: "app-event" }, now)).toThrow(NewerRecordError);
    expect(() => parseRecord({ ...base, kind: "Not A Kind" }, now)).toThrow(BadRecordError);
  });

  test("drops filters it does not know instead of refusing the search", () => {
    const parsed = parseRecord({ ...base, kind: "search", search: "s234567", command: "recent", query: "", results: [], filters: { view: "everything", by: "robot", kinds: ["pr", 7], host: "example.com", since: "soon" } }, now);
    expect(parsed).toMatchObject({ kind: "search", filters: { view: undefined, by: undefined, kinds: ["pr"], host: "example.com", since: undefined } });
  });
});

describe("a post handed in", () => {
  const SCOPE = "github.com/acme/widgets";
  const PAGE = new TextEncoder().encode("<h1>Coverage</h1>");
  const listed = (path: string, data: Uint8Array) => ({ path, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") });
  const post = (over: Record<string, unknown> = {}, by: Principal = CODEX): SpongeRecord =>
    ({ ...envelope(new Date(), by), kind: "post", post: { kind: "file", title: "Coverage by package", why: "auth fell to 61%", scope: SCOPE, place: "acme/widgets", files: [listed("report.html", PAGE)], ...over } }) as SpongeRecord;
  const lastRefused = (store: LinksStore) => store.stats().handedIn.lastRefused ?? "";

  test("brings its files into Sponge's own folder, byte for byte, and leaves the drop folder empty", () => {
    const { store, folder, folders } = fresh();
    const record = post();
    putRecord([folder], record.id, record, [{ path: "report.html", data: PAGE }]);
    expect(takeIn(store, folders)).toEqual({ taken: 1, refused: 0, left: 0 });
    expect(store.posts.view(record.id)).toMatchObject({ id: record.id, title: "Coverage by package", why: "auth fell to 61%", scope: SCOPE, filesHere: true, by: CODEX, session: "session-a", folder: "/work/demo", at: record.at });
    expect(readFileSync(join(store.posts.filesDir!, record.id, "report.html"))).toEqual(Buffer.from(PAGE));
    expect(store.db.query("SELECT source FROM posts WHERE id = ?").get(record.id)).toEqual({ source: "drop" });
    expect(readdirSync(folder)).toEqual([]);

    // Handing in the same post again adds nothing.
    putRecord([folder], record.id, record, [{ path: "report.html", data: PAGE }]);
    expect(takeIn(store, folders)).toEqual({ taken: 1, refused: 0, left: 0 });
    expect(store.posts.stats()).toMatchObject({ posts: 1, threads: 1 });
  });

  test("is refused when a file changed after it was handed in, or was never handed in", () => {
    const { store, folder, folders } = fresh();
    const changed = post();
    const path = putRecord([folder], changed.id, changed, [{ path: "report.html", data: PAGE }]);
    writeFileSync(join(path, "files", "report.html"), "<h1>Changed!!!</h1>".slice(0, PAGE.byteLength));
    const missing = post({ files: [listed("report.html", PAGE), listed("chart.svg", PAGE)] });
    putRecord([folder], missing.id, missing, [{ path: "report.html", data: PAGE }]);
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 2, left: 0 });
    expect(store.posts.has(changed.id)).toBe(false);
    expect(store.posts.has(missing.id)).toBe(false);
    expect(existsSync(join(store.posts.filesDir!, changed.id))).toBe(false);
    expect(readdirSync(folder)).toEqual([]);
  });

  test("is refused when Sponge's own checks refuse it, saying why without repeating a credential", () => {
    const { store, folder, folders } = fresh();
    const leaky = new TextEncoder().encode(`# Deploy\nTOKEN=${SECRETS.github}\n`);
    const record = post({ files: [listed("notes.md", leaky)] });
    putRecord([folder], record.id, record, [{ path: "notes.md", data: leaky }]);
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(lastRefused(store)).toStartWith("notes.md:2 holds what looks like a GitHub token");
    expect(lastRefused(store)).not.toContain(SECRETS.github);

    const long = post({ kind: "note", files: undefined, body: "Merge the copy first.", title: "t".repeat(200) });
    hand(folder, long);
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(lastRefused(store)).toStartWith("A title is at most 120 characters");
    expect(store.posts.stats().posts).toBe(0);
  });

  test("in a person's name is recorded as relayed, since a sandboxed program can claim anyone", () => {
    const { store, folder, folders } = fresh();
    const record = post({}, { kind: "human", app: "oh-sponge" });
    putRecord([folder], record.id, record, [{ path: "report.html", data: PAGE }]);
    takeIn(store, folders);
    expect(store.posts.view(record.id)!.by).toEqual({ kind: "human", via: "relay", app: "oh-sponge" });
  });

  test("is applied before the pin handed in with it, and the pin is placed by when it was made", () => {
    const { store, folder, folders } = fresh();
    const note = post({ kind: "note", files: undefined, body: "host-run queues heavy checks." });
    const pin = { ...envelope(minutesAgo(1)), kind: "post-mark", thread: note.id, field: "pinned", value: true } as SpongeRecord;
    hand(folder, pin); // handed in first
    hand(folder, note);
    expect(takeIn(store, folders)).toEqual({ taken: 2, refused: 0, left: 0 });
    expect(store.posts.view(note.id)).toMatchObject({ kind: "note", pinned: true });

    // The person unpins it now; the handed-in pin, made earlier, does not win it back.
    store.posts.mark(note.id, "pinned", false);
    hand(folder, { ...pin, id: "0123456789abcdef" });
    takeIn(store, folders);
    expect(store.posts.view(note.id)!.pinned).toBe(false);
  });

  test("a mark for a post the store does not have is refused", () => {
    const { store, folder, folders } = fresh();
    hand(folder, { ...envelope(), kind: "post-mark", thread: "0123456789abcdef", field: "archived", value: true });
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(lastRefused(store)).toStartWith("no such post");
  });

  test("dated a few minutes ahead, is placed when it was taken in, so the person's next archive holds", () => {
    const { store, folder, folders } = fresh();
    const ahead = { ...post(), at: new Date(Date.now() + 4 * 60_000).toISOString() } as SpongeRecord;
    putRecord([folder], ahead.id, ahead, [{ path: "report.html", data: PAGE }]);
    expect(takeIn(store, folders)).toEqual({ taken: 1, refused: 0, left: 0 });
    expect(Date.parse(store.posts.view(ahead.id)!.at)).toBeLessThanOrEqual(Date.now());
    store.posts.mark(ahead.id, "archived", true);
    expect(store.posts.view(ahead.id)!.archived).toBe(true);
  });

  test("an open is the person's, so one handed in is refused", () => {
    const { store, folder, folders } = fresh();
    const record = post();
    putRecord([folder], record.id, record, [{ path: "report.html", data: PAGE }]);
    takeIn(store, folders);
    hand(folder, { ...envelope(), kind: "post-mark", thread: record.id, field: "opened", value: "2099-01-01T00:00:00.000Z" });
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(lastRefused(store)).toContain("only the person's panel records an open");
    expect(store.posts.view(record.id)!.openedAt).toBeNull();
  });

  test("an author is named only in identifiers, so no record can pass for the person", () => {
    const { store, folder, folders } = fresh();
    const forged = [
      { kind: "agent", provider: "openai", app: "You" },
      { kind: "agent", provider: "openai", app: "the person" },
      { kind: "automation", via: "You" },
      { kind: "agent", provider: "openai", app: "codex", model: "gpt-5 (You)" },
    ] as Principal[];
    for (const by of forged) {
      const record = post({}, by);
      putRecord([folder], record.id, record, [{ path: "report.html", data: PAGE }]);
    }
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 4, left: 0 });
    expect(store.posts.stats().posts).toBe(0);

    // However a name got in, only the person's own records read as theirs.
    for (const by of [...forged, { kind: "automation", via: "You-know-who" }, { kind: "agent", app: "  You  " }] as Principal[])
      expect(authorName(by)).not.toMatch(/^You\b/);
    expect(authorName({ kind: "automation", via: "task-notification" })).toBe("automation (task notification)");
    expect(authorName({ kind: "agent", provider: "anthropic", app: "claude-code", model: "claude-opus-5-5" })).toBe("Claude Opus");
    expect(authorName({ kind: "agent", provider: "openai", app: "codex", model: "gpt-5.1-codex" })).toBe("Codex gpt-5.1-codex");
    expect(authorName({ kind: "human", via: "relay", app: "oh-sponge" })).toBe("You (via agent)");
  });
});

describe("an ask to show a post or close its tab", () => {
  const SCOPE = "github.com/acme/widgets";
  const link = (store: LinksStore, kind: "link" | "note" = "link") => {
    const e = envelope();
    const post = kind === "link" ? { kind, title: "Coverage", url: "https://example.org/coverage", scope: SCOPE } : { kind, title: "Merge first", body: "Merge the copy first.", scope: SCOPE };
    applyRecord(store, { ...e, kind: "post", post } as SpongeRecord, false);
    return e.id;
  };
  const asks = (store: LinksStore) => store.db.query("SELECT what, post, session, oh_session FROM uses WHERE what IN ('open', 'close') ORDER BY rowid").all();

  test("handed in, is recorded once with the OH session that asked", () => {
    const { store, folder, folders } = fresh();
    const thread = link(store);
    // Taken in by when each was made: the close a minute after the open.
    const open = { ...envelope(new Date(Date.now() - 60_000)), kind: "open", thread, ohSession: "oh-3" } as SpongeRecord;
    hand(folder, open);
    hand(folder, { ...envelope(), kind: "close", thread });
    expect(takeIn(store, folders)).toEqual({ taken: 2, refused: 0, left: 0 });
    hand(folder, open);
    takeIn(store, folders);
    expect(asks(store)).toEqual([
      { what: "open", post: thread, session: "session-a", oh_session: "oh-3" },
      { what: "close", post: thread, session: "session-a", oh_session: null },
    ]);
  });

  test("is refused for a note, and for a post the store does not have", () => {
    const { store, folder, folders } = fresh();
    const note = link(store, "note");
    hand(folder, { ...envelope(), kind: "open", thread: note });
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(store.stats().handedIn.lastRefused).toStartWith("a note is not opened");
    hand(folder, { ...envelope(), kind: "close", thread: "0123456789abcdef" });
    expect(takeIn(store, folders)).toEqual({ taken: 0, refused: 1, left: 0 });
    expect(store.stats().handedIn.lastRefused).toStartWith("no such post");
    expect(asks(store)).toEqual([]);
  });

  test("names a post by its id, and an OH session in a few words", () => {
    const now = new Date();
    const base = { ...newEnvelope(CODEX, "session-a", "/work/demo", now), kind: "open" };
    expect(parseRecord({ ...base, thread: "0123456789abcdef", ohSession: "oh-1" }, now)).toMatchObject({ kind: "open", thread: "0123456789abcdef", ohSession: "oh-1" });
    for (const bad of [{ thread: "coverage" }, { thread: 7 }, { thread: "0123456789abcdef", ohSession: "x".repeat(201) }, { kind: "close" }])
      expect(() => parseRecord({ ...base, ...bad }, now)).toThrow(BadRecordError);
  });

  test("panel records require their issuing session and the target appropriate to the action", () => {
    const { store, folder, folders } = fresh();
    const thread = link(store);
    const base = { ...envelope(), kind: "panel", action: "focus", ohSession: "oh-4" };
    for (const invalid of [
      { ohSession: undefined }, { ohSession: " " }, { ohSession: "x".repeat(201) }, { action: "unknown" },
      { action: "open" }, { action: "close" }, { action: "hide", thread }, { action: "show", thread }, { thread: "abcd" },
    ]) expect(() => parseRecord({ ...base, ...invalid })).toThrow(BadRecordError);
    hand(folder, base);
    hand(folder, { ...base, ...envelope(), thread });
    hand(folder, { ...base, ...envelope(), thread: link(store, "note") });
    hand(folder, { ...base, ...envelope(), thread: "0123456789abcdef" });
    expect(takeIn(store, folders)).toEqual({ taken: 2, refused: 2, left: 0 });
    const controls = store.db.query("SELECT post, oh_session FROM uses WHERE what = 'panel-focus' ORDER BY post").all();
    expect(controls).toEqual([{ post: null, oh_session: "oh-4" }, { post: thread, oh_session: "oh-4" }]);
    hand(folder, base);
    takeIn(store, folders);
    expect(store.posts.stats().uses).toBe(2);
  });
});
