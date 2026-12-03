import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { boardSync, CATALOG_BYTES } from "../src/board-sync.ts";
import { CHUNK_BYTES, fileStatus, preferFile } from "../src/board-files.ts";
import { Collector } from "../src/extract/collect.ts";
import { asFile, linkedThread, postLink, type PostInput } from "../src/posts.ts";
import { LinksStore } from "../src/store.ts";
import { OWNER, SECRETS } from "./fixture.ts";

const paths: string[] = [],
  stores: LinksStore[] = [];
function replica(path?: string) {
  if (!path) {
    const dir = mkdtempSync(join(tmpdir(), "board-sync-test-"));
    paths.push(dir);
    path = join(dir, "board.sqlite");
  }
  const s = new LinksStore(path, OWNER);
  stores.push(s);
  return s;
}
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});
const id = () => randomBytes(8).toString("hex");
const now = () => new Date().toISOString();
function post(s: LinksStore, input: Partial<PostInput> = {}) {
  return s.posts.add(
    {
      id: id(),
      at: now(),
      kind: "link",
      title: "Release plan",
      url: "https://example.org/releases",
      by: { kind: "agent", provider: "openai", model: "gpt-6" },
      scope: "github.com/example/repo",
      session: "private-transcript-session",
      ohSession: "private-oh-session",
      folder: "/home/private/session",
      ...input,
    },
    "cli",
  );
}
function file(s: LinksStore, data: Buffer, name = "docs/index.html") {
  const item = asFile(name, data);
  const ref = id();
  s.posts.add(
    { id: ref, at: now(), kind: "file", title: "Posted page", scope: null, by: { kind: "human" }, files: [item], entry: name },
    "cli",
    () => data,
  );
  return { post: ref, sha256: item.sha256 };
}
// Deliberately go through the same JSON serialization and command boundaries as the daemon.
const op = (s: LinksStore, method: string, input: object = {}) =>
  JSON.parse(JSON.stringify(boardSync(s, method, JSON.parse(JSON.stringify(input)))));
function copy(a: LinksStore, b: LinksStore) {
  const peer = a.device.id;
  let batch;
  do {
    batch = op(a, "pull", op(b, "cursor", { peer }));
    expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(CATALOG_BYTES);
    op(b, "apply", { peer, batch });
  } while (batch.more);
  return batch;
}
function nextPart(a: LinksStore, b: LinksStore) {
  const peer = a.device.id;
  const request = op(b, "want", { peer }).want[0];
  if (!request) throw new Error("Expected a file request");
  const chunk = op(a, "read", request);
  return { request, chunk, apply: () => op(b, "put", { peer, chunk }) };
}

test("a share that arrives after pairing keeps the address's existing archive state", () => {
  const a = replica(), b = replica();
  const at = new Date(Date.now() - 3600_000).toISOString();
  const first = post(a, { at });
  const offline = post(b, { at });
  a.posts.mark(first.thread, "archived", true);
  copy(a, b);
  copy(b, a);
  for (const peer of [a, b]) {
    expect(peer.posts.list({ kinds: ["link"] })).toEqual([]);
    expect(peer.posts.view(first.thread)?.archived).toBe(true);
    expect(peer.posts.view(offline.thread)?.archived).toBe(true);
  }
  b.posts.mark(offline.thread, "archived", false);
  copy(b, a);
  expect(a.posts.list({ kinds: ["link"] })).toHaveLength(1);
  expect(b.posts.list({ kinds: ["link"] })).toHaveLength(1);
});

test("a public link stays archived on new peers after its source share is manually pruned", () => {
  const a = replica(), b = replica(), relay = replica();
  const at = new Date(Date.now() - 3600_000).toISOString();
  const first = post(a, { at });
  const offline = post(b, { at });
  a.posts.mark(first.thread, "archived", true);
  a.prune({ now: new Date(Date.now() + 31 * 86400000) });
  expect(a.posts.view(first.thread)).toBeNull();

  copy(a, relay);
  const batch = copy(relay, b);
  expect(batch.records).toContainEqual(expect.objectContaining({ t: "mark", target: "post:" + first.thread, field: "archived" }));
  expect(b.posts.view(offline.thread)?.archived).toBe(true);
  copy(b, a);
  expect(a.posts.view(offline.thread)?.archived).toBe(true);

  const restored = replica();
  op(restored, "cursor", { peer: a.device.id });
  const backup = [...a.exportLines()];
  const legacy = backup.map((line) => {
    const { post_link_key, ...previous } = JSON.parse(line);
    return JSON.stringify(previous);
  });
  restored.importLines(legacy);
  restored.importLines(backup);
  const restoredBatch = copy(restored, replica());
  expect(restoredBatch.records).toContainEqual(expect.objectContaining({ t: "mark", target: "post:" + first.thread, field: "archived" }));
});

test("legacy records feed a bounded allowlist; state is passive on a new peer and converges in both directions", () => {
  const a = replica(),
    b = replica();
  const { thread } = post(a, { name: "release", open: true });
  const local = post(a, { kind: "page", url: "http://localhost:4572/private-page-token" });
  const note = post(a, { kind: "note", title: "Build note", body: "Read the source issue.", scope: "/Users/secret/private-worktree" });
  const c = new Collector();
  const ctx = { at: now(), device: a.device.id, session: "TOP-SECRET-SESSION", source: "codex", project: "/Users/secret/w", entryKey: "k" };
  c.emitText(ctx, "TOP-SECRET-CONTEXT [TOP-SECRET-LABEL](https://example.org/article)", { kind: "human" }, "sent");
  c.emitText({ ...ctx, entryKey: "k2" }, "https://example.org/agent-only", { kind: "agent" }, "sent");
  c.emitText({ ...ctx, entryKey: "k3" }, "https://example.org/signed?token=private-value", { kind: "human" }, "sent");
  c.emitText({ ...ctx, entryKey: "k4" }, "http://192.168.1.117/private", { kind: "human" }, "sent");
  a.ingest(c);
  a.save({ url: "https://example.org/saved", by: { kind: "human" }, source: "ui", title: "An explicit title", note: "An explicit note" });
  a.posts.mark(thread, "title", "Human title");
  a.posts.mark(thread, "pinned", true);
  a.posts.mark(thread, "opened", now());
  a.mark("https://example.org/article", "archived", true);
  a.mark("https://example.org/article", "read", now());
  const batch = copy(a, b),
    wire = JSON.stringify(batch);
  for (const secret of [
    "TOP-SECRET",
    "private-value",
    "/Users",
    "/home/",
    "private-oh-session",
    "private-transcript-session",
    "private-page-token",
    "agent-only",
    "192.168.",
    "localhost",
    '"opened"',
    '"read"',
  ])
    expect(wire).not.toContain(secret);
  expect(wire).toContain("An explicit title");
  expect(b.posts.view(thread)).toMatchObject({
    title: "Human title",
    pinned: true,
    openedAt: null,
    open: false,
    session: null,
    ohSession: null,
  });
  expect(b.posts.view(local.thread)?.url).toBeNull();
  expect(b.posts.view(note.thread)?.scope).toMatch(/^folder:[a-f0-9]{16}$/);
  expect(b.db.query("SELECT count(*) AS n FROM uses").get()).toEqual({ n: 0 });
  expect(b.db.query("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  expect(b.db.query("SELECT count(*) AS n FROM links").get()).toEqual({ n: 2 });
  expect(b.db.query("SELECT archived,read_at FROM link_state WHERE key='https://example.org/article'").get()).toEqual({
    archived: 1,
    read_at: null,
  });
  expect(op(b, "apply", { peer: a.device.id, batch }).after).toBe(batch.next);
  b.posts.mark(thread, "pinned", false);
  copy(b, a);
  copy(a, b);
  expect(a.posts.view(thread)?.pinned).toBe(false);
  expect(op(a, "pull", op(b, "cursor", { peer: a.device.id })).records).toEqual([]);
  expect(linkedThread(postLink(thread, "Hello").link)).toBe(thread);
  expect(linkedThread("oh-computer://sponge/post/" + thread)).toBe(thread);
  expect(postLink(thread, "Hello").link).toBe("oh-computer://board/post/" + thread);
});

test("verified attachment chunks survive a restart, repeat safely, and forward only after complete", () => {
  const a = replica(),
    b = replica(),
    c = replica();
  const bytes = Buffer.from("synthetic sample\n".repeat(9000)),
    ref = file(a, bytes);
  file(a, Buffer.from("smaller"));
  copy(a, b);
  expect(fileStatus(b, ref.post, false)).toEqual({ fileAvailability: "pending", receivedBytes: 0 });
  preferFile(b, ref.post);
  const first = nextPart(a, b);
  expect(first.request).toMatchObject({ ...ref, offset: 0 });
  expect(Buffer.from(first.chunk.data, "base64").length).toBe(CHUNK_BYTES);
  expect(first.apply()).toEqual({ v: 1, complete: false });
  expect(first.apply().complete).toBe(false);
  expect(b.posts.filesOf(ref.post)?.folder).toBeNull();
  copy(b, c);
  expect(op(c, "want", { peer: b.device.id }).want).toEqual([]);
  const dbPath = join(dirname(b.posts.filesDir!), "board.sqlite");
  b.close();
  stores.splice(stores.indexOf(b), 1);
  const restarted = replica(dbPath);
  expect(op(restarted, "want", { peer: a.device.id }).want[0]).toEqual({ ...ref, offset: CHUNK_BYTES });
  expect(fileStatus(restarted, ref.post, false).receivedBytes).toBe(CHUNK_BYTES);
  while (!restarted.posts.filesOf(ref.post)!.folder) nextPart(a, restarted).apply();
  expect(readFileSync(join(restarted.posts.filesOf(ref.post)!.folder!, "docs/index.html"))).toEqual(bytes);
  copy(restarted, c);
  expect(op(c, "want", { peer: restarted.device.id }).want).toContainEqual({ ...ref, offset: 0 });
  expect(op(restarted, "put", { peer: a.device.id, chunk: first.chunk }).complete).toBe(true);
});

test("rejected bytes, private directory components, manifest prefixes, credentialed text, tombstones and revoked offers", () => {
  const a = replica(),
    b = replica(),
    peer = a.device.id;
  const data = Buffer.from("A".repeat(CHUNK_BYTES + 1)),
    ref = file(a, data),
    batch = copy(a, b);
  const first = nextPart(a, b);
  first.apply();
  const wrong = nextPart(a, b).chunk;
  expect(() => op(b, "put", { peer, chunk: { ...wrong, data: Buffer.from("B").toString("base64") } })).toThrow("digest");
  expect(b.posts.filesOf(ref.post)?.folder).toBeNull();
  expect(fileStatus(b, ref.post, false).receivedBytes).toBe(0);
  const prefix = structuredClone(batch);
  prefix.records[0].files.push({ ...prefix.records[0].files[0], path: "docs/index.html/more.html" });
  const other = replica();
  expect(() => op(other, "apply", { peer, batch: prefix })).toThrow();
  expect(op(other, "cursor", { peer }).epoch).toBeNull();
  const root = a.posts.filesOf(ref.post)!.folder!;
  const moved = join(dirname(root), "files-moved");
  renameSync(join(root, "docs"), moved);
  symlinkSync(moved, join(root, "docs"), "dir");
  expect(op(a, "read", { ...ref, offset: 0 })).toEqual({ v: 1, ...ref, offset: 0, data: "", available: false, size: 0 });
  expect(op(a, "read", { post: ref.post, sha256: "0".repeat(64), offset: 0 }).available).toBe(false);
  expect(op(b, "peers").peers).toEqual([peer]);
  op(b, "forget", { peer });
  expect(op(b, "peers").peers).toEqual([]);
  expect(fileStatus(b, ref.post, false).fileAvailability).toBe("unavailable");
  expect(() => op(b, "put", { peer, chunk: first.chunk })).toThrow("no matching");
  expect(b.posts.has(ref.post)).toBe(true);
  // A source may still advertise the metadata if the relationship is explicitly paired again.
  op(b, "apply", { peer, batch });
  expect(op(b, "want", { peer }).want).toEqual([{ ...ref, offset: 0 }]);
});

test("an archive tombstone survives local retention, and a later offline restore or pin can recover its post", () => {
  const a = replica(),
    b = replica(),
    c = replica();
  const { thread } = post(a, { kind: "note", body: "Offline change", title: "Note" });
  copy(a, b);
  copy(a, c);
  a.posts.mark(thread, "archived", true);
  a.prune({ now: new Date(Date.now() + 120 * 86400000) });
  expect(a.posts.has(thread)).toBe(false);
  copy(a, c);
  expect(c.posts.view(thread)?.archived).toBe(true);
  b.posts.mark(thread, "pinned", true);
  b.posts.mark(thread, "archived", false);
  copy(b, a);
  copy(a, c);
  for (const s of [a, c]) expect(s.posts.view(thread)).toMatchObject({ pinned: true, archived: false });
});

test("evicted bytes stay on the peer until a new explicit request, and older corrupt catalog rows do not block later posts", () => {
  const a = replica(),
    b = replica(),
    ref = file(a, Buffer.from("static contents"));
  const broken = post(a, { title: "Old broken import" });
  a.db.query("UPDATE posts SET by_json='{' WHERE id=?").run(broken.thread);
  const later = post(a);
  copy(a, b);
  expect(b.posts.has(later.thread)).toBe(true);
  expect(b.posts.has(broken.thread)).toBe(false);
  expect(nextPart(a, b).apply().complete).toBe(true);
  b.prune({ now: new Date(Date.now() + 120 * 86400000) });
  expect(b.posts.filesOf(ref.post)?.folder).toBeNull();
  expect(op(b, "want", { peer: a.device.id }).want).toEqual([]);
  expect(fileStatus(b, ref.post, false).fileAvailability).toBe("onPeer");
  preferFile(b, ref.post);
  expect(nextPart(a, b).apply().complete).toBe(true);
});

test("a credential in historical posted bytes never travels, and received credential bytes never become a view", () => {
  const a = replica(),
    b = replica(),
    data = Buffer.from(SECRETS.github);
  const ref = file(a, Buffer.alloc(data.length, 65), "file.txt"),
    f = asFile("file.txt", data);
  writeFileSync(join(a.posts.filesOf(ref.post)!.folder!, "file.txt"), data);
  a.db.query("UPDATE posts SET files=? WHERE id=?").run(JSON.stringify([{ path: f.path, bytes: f.bytes, sha256: f.sha256 }]), ref.post);
  const batch = copy(a, b);
  expect(JSON.stringify(batch)).not.toContain(SECRETS.github);
  expect(op(a, "read", { post: ref.post, sha256: f.sha256, offset: 0 }).available).toBe(false);
  const chunk = { v: 1, post: ref.post, sha256: f.sha256, offset: 0, size: f.bytes, available: true, data: data.toString("base64") };
  expect(() => op(b, "put", { peer: a.device.id, chunk })).toThrow("credential");
  expect(b.posts.filesOf(ref.post)?.folder).toBeNull();
  expect(op(b, "want", { peer: a.device.id }).want).toEqual([]);
});

test("cursor rejects holes and obsolete epochs, applies empty first inventory, and paging caps JSON bytes", () => {
  const a = replica(),
    b = replica(),
    fresh = replica(),
    peer = "paired-machine";
  for (let i = 0; i < 200; i++) post(a, { kind: "note", title: "Large note", body: "ab ".repeat(620) });
  const start = op(a, "pull", { v: 1, epoch: null, after: 0 });
  expect(start.more).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(start))).toBeLessThanOrEqual(CATALOG_BYTES);
  const next = op(a, "pull", { v: 1, epoch: start.epoch, after: start.next });
  expect(() => op(b, "apply", { peer, batch: next })).toThrow();
  op(b, "apply", { peer, batch: start });
  op(b, "apply", { peer, batch: next });
  const empty = op(fresh, "pull", op(b, "cursor", { peer }));
  expect(empty).toMatchObject({ from: 0, next: 0, records: [] });
  op(b, "apply", { peer, batch: empty });
  expect(() => op(b, "apply", { peer, batch: start })).toThrow("epoch");
  expect(op(b, "cursor", { peer }).epoch).toBe(empty.epoch);
});

test("the CLI wakes only its paired local control socket, without sending Board data", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bw-"));
  paths.push(dir);
  const socket = join(dir, "s"),
    received: string[] = [];
  const arrival = Promise.withResolvers<void>();
  let acknowledged = false;
  const control = Bun.listen({
    unix: socket,
    socket: {
      data(client, bytes) {
        received.push(bytes.toString());
        if (received.join("").endsWith("\n")) {
          arrival.resolve();
          setTimeout(() => {
            acknowledged = true;
            client.end('{"ok":true}\n');
          }, 175);
        }
      },
    },
  });
  try {
    const env = {
      ...process.env,
      OH_BOARD_DB: join(dir, "synthetic.sqlite"),
      OH_BOARD_DROP: join(dir, "drop"),
      OH_BOARD_CONFIG: join(dir, "no-config"),
      OH_BOARD_TRANSCRIPTS: join(dir, "no-transcripts"),
      OH_BOARD_WAKE_SOCKET: socket,
    };
    const run = (args: string[], stdin = "") =>
      Bun.spawn([process.execPath, "apps/sponge/src/cli.ts", ...args], { env, stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const child = run([
      "post",
      "https://example.org/release",
      "--title",
      "Private report name",
      "--why",
      "Review before shipping",
      "--json",
    ]);
    const posted = await new Response(child.stdout).json();
    expect(posted).toMatchObject({ posted: "Private report name", handedIn: false });
    expect(await child.exited).toBe(0);
    await arrival.promise;
    expect(acknowledged).toBe(true);
    expect(received.join("")).toBe('{"method":"board.sync_now"}\n');
    const read = run(["sync", "cursor"], '{"peer":"other"}');
    expect(await read.exited).toBe(0);
    expect(received.length).toBe(1);
  } finally {
    control.stop(true);
  }
}, 15000);

test("the mobile reader selects one visible thread and can read only the manifest and bytes of a version in it", () => {
  const a = replica();
  const files = [asFile("index.html", Buffer.from("page one")), asFile("index.html", Buffer.from("page two"))];
  const first = id(),
    second = id(),
    unrelated = file(a, Buffer.from("unrelated"), "index.html");
  const publish = (ref: string, f: (typeof files)[number], at: string) =>
    a.posts.add(
      {
        id: ref,
        kind: "file",
        at,
        files: [f],
        title: "Plan",
        name: "plan",
        scope: "github.com/example/repo",
        by: { kind: "agent" },
        session: "hidden-session",
        ohSession: "hidden-drawer",
        folder: "/home/private",
      },
      "cli",
      () => f.data,
    );
  const { thread } = publish(first, files[0]!, new Date(Date.now() - 1000).toISOString());
  publish(second, files[1]!, now());
  a.posts.mark(thread, "title", "Latest plan");
  const current = op(a, "post", { thread });
  expect(current).toMatchObject({
    v: 1,
    thread,
    found: true,
    post: { id: second, title: "Latest plan", kind: "file", available: true, bytes: 8, files: [{ path: "index.html" }] },
  });
  const selected = op(a, "post", { thread, post: first });
  expect(selected.post.id).toBe(first);
  expect(JSON.stringify(selected)).not.toMatch(/hidden-session|hidden-drawer|\/home\/private|scope|by_json/);
  const request = { thread, post: first, sha256: files[0]!.sha256, offset: 0 };
  expect(Buffer.from(op(a, "post", request).chunk.data, "base64").toString()).toBe("page one");
  expect(op(a, "post", { thread, post: unrelated.post })).toMatchObject({ found: false, post: null });
  expect(op(a, "post", { thread, post: unrelated.post, sha256: unrelated.sha256, offset: 0 }).chunk).toMatchObject({
    data: "",
    available: false,
  });
  expect(op(a, "post", { thread, post: first, sha256: unrelated.sha256, offset: 0 }).chunk.available).toBe(false);
  const live = post(a, { kind: "page", url: "http://localhost:19800/private" });
  expect(op(a, "post", { thread: live.thread }).post).toMatchObject({ kind: "page", available: false });
  expect(JSON.stringify(op(a, "post", { thread: live.thread }))).not.toContain("localhost");
  const note = post(a, { kind: "note", body: "For other sessions" });
  expect(op(a, "post", { thread: note.thread })).toMatchObject({ found: false, post: null });
  a.posts.mark(thread, "archived", true);
  expect(op(a, "post", { thread })).toMatchObject({ found: false, post: null });
  expect(op(a, "post", request).chunk.available).toBe(false);
  a.posts.mark(thread, "archived", false);
  expect(op(a, "post", request).chunk.available).toBe(true);
});

test("capability probe does not create a store; aliases use the existing SQLite path", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-cli-test-"));
  paths.push(dir);
  const db = join(dir, "state.sqlite"),
    env = { ...process.env, OH_BOARD_DB: db, OH_BOARD_DROP: join(dir, "drop"), OH_BOARD_CONFIG: join(dir, "absent.yaml") };
  const run = (args: string[], input = "") =>
    Bun.spawnSync([process.execPath, "apps/sponge/src/cli.ts", ...args], { env, stdin: Buffer.from(input) });
  expect(run(["sync", "version"]).stdout.toString()).toBe('{"v":1,"board_post":true}\n');
  expect(existsSync(db)).toBe(false);
  expect(run(["version"]).stdout.toString()).toStartWith("oh-board ");
  const peers = run(["sync", "peers"]);
  expect(peers.stderr.toString()).toBe("");
  expect(JSON.parse(peers.stdout.toString())).toEqual({ v: 1, peers: [] });
  expect(existsSync(db)).toBe(true);
});
