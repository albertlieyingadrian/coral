// Attachments are addressed by (posted version, digest). No network operation accepts a filesystem path.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { write } from "@hraness/coral/sqlite";
import { HASH, catalogRecord, integer, object, stringId } from "./board-records.ts";
import { nudgeBoard } from "./board-wake.ts";
import { LIMITS, POST_ID, credentialIn, type PostFile } from "./posts.ts";
import type { LinksStore } from "./store.ts";

export const CHUNK_BYTES = 48 * 1024;
const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

interface Offer {
  post: string;
  files: string;
}
type Chunks = { n: number; count: number };
function progress(store: LinksStore, peer: string, post: string, hash: string): Chunks {
  return store.db
    .query("SELECT coalesce(sum(length(data)),0) AS n, count(*) AS count FROM board_chunks WHERE peer=? AND post=? AND hash=?")
    .get(peer, post, hash) as Chunks;
}
function uniqueFiles(files: PostFile[]) {
  return Array.from(new Map(files.map((f) => [f.sha256, f])).values());
}

export function wants(store: LinksStore, peer: string) {
  const offers = store.db
    .query(
      `SELECT o.post, p.files FROM board_offers o JOIN posts p ON p.id=o.post JOIN threads t ON t.thread=p.thread
    WHERE o.peer=? AND o.available=1 AND o.retry_at<=? AND p.files_here=0 AND
      (o.priority>0 OR (t.latest=p.id AND t.archived=0 AND NOT EXISTS(SELECT 1 FROM board_evicted e WHERE e.post=p.id)))
    ORDER BY o.priority DESC,p.bytes,p.at DESC LIMIT 16`,
    )
    .all(peer, Date.now()) as Offer[];
  const want: { post: string; sha256: string; offset: number }[] = [];
  for (const o of offers) {
    for (const f of uniqueFiles(JSON.parse(o.files))) {
      const p = progress(store, peer, o.post, f.sha256);
      if (!p.count || p.n < f.bytes) want.push({ post: o.post, sha256: f.sha256, offset: p.n });
      if (want.length === 16) return { v: 1, want };
    }
  }
  return { v: 1, want };
}
function part(fd: number, size: number, offset: number) {
  const b = Buffer.alloc(size);
  let done = 0;
  while (done < size) {
    const n = readSync(fd, b, done, size - done, offset + done);
    if (!n) throw new Error("The attachment changed while reading.");
    done += n;
  }
  return b;
}

/** A file existed in the posted manifest and still matches the bytes verified when it was posted. */
function readPart(store: LinksStore, post: string, f: PostFile, folder: string, offset: number): Buffer {
  let dir = dirname(folder);
  if (!lstatSync(dir).isDirectory() || !lstatSync(folder).isDirectory()) throw new Error("Missing post folder.");
  dir = folder;
  const steps = f.path.split("/");
  for (const segment of steps.slice(0, -1)) {
    dir = join(dir, segment);
    if (!lstatSync(dir).isDirectory()) throw new Error("Invalid attachment folder.");
  }
  const fd = openSync(join(dir, steps.at(-1)!), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size !== BigInt(f.bytes)) throw new Error("Changed attachment size.");
    const signature = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(",");
    const last = store.db.query("SELECT signature FROM board_checked WHERE post=? AND hash=?").get(post, f.sha256) as {
      signature: string;
    } | null;
    const size = Math.min(CHUNK_BYTES, f.bytes - offset);
    let chunk: Buffer;
    if (last?.signature === signature) chunk = part(fd, size, offset);
    else {
      const data = part(fd, f.bytes, 0);
      if (digest(data) !== f.sha256 || credentialIn([{ path: f.path, data }]))
        throw new Error("Attachment did not pass its original checks.");
      chunk = data.subarray(offset, offset + size);
    }
    const end = fstatSync(fd, { bigint: true });
    if (end.size !== st.size || end.mtimeNs !== st.mtimeNs || end.ctimeNs !== st.ctimeNs)
      throw new Error("Attachment changed during transfer.");
    if (last?.signature !== signature)
      store.db.query("INSERT OR REPLACE INTO board_checked(post,hash,signature) VALUES(?,?,?)").run(post, f.sha256, signature);
    return chunk;
  } finally {
    closeSync(fd);
  }
}
export function readChunk(store: LinksStore, r: Record<string, unknown>) {
  const post = stringId(r.post, POST_ID),
    sha256 = stringId(r.sha256, HASH),
    offset = integer(r.offset);
  const unavailable = { v: 1, post, sha256, offset, available: false, data: "", size: 0 };
  try {
    const p = store.posts.filesOf(post),
      f = p?.files.find((f) => f.sha256 === sha256);
    if (!p?.folder || !f || offset % CHUNK_BYTES !== 0 || (offset > 0 && offset >= f.bytes)) return unavailable;
    // Never trust a full export's imported or historical manifest. It did not necessarily pass the paired catalog checks.
    if (!catalogRecord(store, { seq: 0, kind: "post", ref: post })) return unavailable;
    return {
      v: 1,
      post,
      sha256,
      offset,
      available: true,
      data: readPart(store, post, f, p.folder, offset).toString("base64"),
      size: f.bytes,
    };
  } catch {
    return unavailable;
  }
}

export function putChunk(store: LinksStore, peer: string, input: unknown) {
  const c = object(input),
    post = stringId(c.post, POST_ID),
    hash = stringId(c.sha256, HASH),
    offset = integer(c.offset);
  if (c.v !== 1 || typeof c.available !== "boolean" || typeof c.data !== "string" || c.data.length > (CHUNK_BYTES * 4) / 3)
    throw new Error("Invalid Board chunk.");
  const status = write(store.db, () => {
    const offer = store.db.query("SELECT available FROM board_offers WHERE peer=? AND post=?").get(peer, post) as {
      available: number;
    } | null;
    const p = store.posts.filesOf(post),
      f = p?.files.find((f) => f.sha256 === hash);
    if (!offer || !f) throw new Error("This peer has no matching attachment offer.");
    if (p!.folder) return { complete: true };
    // Occurs when a peer pruned a local copy after its offer or its file no longer validates. Try again later.
    if (!c.available) {
      store.db.query("UPDATE board_offers SET retry_at=? WHERE peer=? AND post=?").run(Date.now() + 60_000, peer, post);
      return { complete: false };
    }
    if (!offer.available || c.size !== f.bytes || offset % CHUNK_BYTES !== 0 || (offset > 0 && offset >= f.bytes))
      throw new Error("Invalid Board chunk range.");
    const data = Buffer.from(c.data as string, "base64");
    if (data.toString("base64") !== c.data || data.length !== Math.min(CHUNK_BYTES, f.bytes - offset))
      throw new Error("Invalid Board chunk bytes.");
    const state = progress(store, peer, post, hash);
    if (offset > state.n) throw new Error("A preceding attachment chunk is missing.");
    if (offset < state.n) return { complete: false }; // retry of an acknowledged chunk
    if (data.length) {
      let total = (store.db.query("SELECT coalesce(sum(length(data)),0) AS n FROM board_chunks").get() as { n: number }).n;
      if (total + data.length > 2 * LIMITS.postBytes) {
        const others = store.db
          .query("SELECT peer,post,sum(length(data)) AS n FROM board_chunks WHERE peer!=? OR post!=? GROUP BY peer,post ORDER BY max(at)")
          .all(peer, post) as { peer: string; post: string; n: number }[];
        for (const old of others) {
          store.db.query("DELETE FROM board_chunks WHERE peer=? AND post=?").run(old.peer, old.post);
          total -= old.n;
          if (total + data.length <= 2 * LIMITS.postBytes) break;
        }
      }
    }
    store.db
      .query("INSERT OR IGNORE INTO board_chunks(peer,post,hash,off,data,at) VALUES(?,?,?,?,?,?)")
      .run(peer, post, hash, offset, data, Date.now());
    if (offset + data.length < f.bytes) return { complete: false };
    const assemble = (f: PostFile) =>
      Buffer.concat(
        (
          store.db.query("SELECT data FROM board_chunks WHERE peer=? AND post=? AND hash=? ORDER BY off").all(peer, post, f.sha256) as {
            data: Uint8Array;
          }[]
        ).map((row) => row.data),
      );
    // Release bad bytes and the persisted offset in the same transaction. Retry this source from zero later.
    if (digest(assemble(f)) !== hash) {
      store.db.query("DELETE FROM board_chunks WHERE peer=? AND post=? AND hash=?").run(peer, post, hash);
      store.db.query("UPDATE board_offers SET retry_at=? WHERE peer=? AND post=?").run(Date.now() + 60_000, peer, post);
      return { complete: false, error: "The received attachment did not match its digest." };
    }
    for (const file of uniqueFiles(p!.files)) {
      const state = progress(store, peer, post, file.sha256);
      if (!state.count || state.n !== file.bytes) return { complete: false };
    }
    const files = p!.files.map((file) => ({ path: file.path, data: assemble(file) }));
    if (credentialIn(files)) {
      store.db.query("DELETE FROM board_chunks WHERE peer=? AND post=?").run(peer, post);
      store.db.query("UPDATE board_offers SET available=0 WHERE peer=? AND post=?").run(peer, post);
      return { complete: false, error: "The attachment contains a credential." };
    }
    store.posts.placeSyncedFiles(post, files);
    store.db.query("DELETE FROM board_chunks WHERE post=?").run(post);
    return { complete: true };
  });
  if (status.error) throw new Error(status.error);
  return { v: 1, complete: status.complete };
}

export function fileStatus(store: LinksStore, post: string, here: boolean) {
  if (here) return { fileAvailability: "local" as const };
  if (!store.db.query("SELECT 1 FROM sqlite_master WHERE name='board_offers'").get()) return { fileAvailability: "unavailable" as const };
  const pending = store.db.query("SELECT 1 FROM board_offers WHERE post=? AND available=1 AND retry_at<=? LIMIT 1").get(post, Date.now());
  const evicted = store.db.query("SELECT 1 FROM board_evicted WHERE post=?").get(post);
  const received = store.db
    .query("SELECT max(n) AS n FROM (SELECT sum(length(data)) AS n FROM board_chunks WHERE post=? GROUP BY peer)")
    .get(post) as { n: number | null };
  return {
    fileAvailability: pending ? (evicted ? ("onPeer" as const) : ("pending" as const)) : ("unavailable" as const),
    receivedBytes: received.n ?? 0,
  };
}
export function preferFile(store: LinksStore, post: string) {
  nudgeBoard(store.db.filename);
  if (store.readOnly || !store.db.query("SELECT 1 FROM sqlite_master WHERE name='board_offers'").get()) return;
  const now = Date.now();
  store.db.query("DELETE FROM board_evicted WHERE post=?").run(post);
  store.db.query("UPDATE board_offers SET priority=? WHERE post=? AND priority<?").run(now, post, now - 30000);
}
