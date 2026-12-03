// One local CLI operation per call. Only pull and read represent data a paired peer may request.
// Router supplies the authenticated peer to cursor/apply/want/put/forget and owns revocation.
import { randomBytes } from "node:crypto";
import { write } from "@hraness/coral/sqlite";
import { preferFile, putChunk, readChunk, wants } from "./board-files.ts";
import { nudgeBoard } from "./board-wake.ts";
import {
  HASH,
  catalogRecord,
  eligibleLink,
  integer,
  object,
  record,
  stringId,
  type BoardRecord,
  type JournalEntry,
} from "./board-records.ts";
import type { LinksStore } from "./store.ts";
import { POST_ID, THREAD_ID, postLinkKey } from "./posts.ts";
import { scrubText } from "./scrub.ts";
import { canonicalize } from "./url.ts";

export const CATALOG_BYTES = 256 * 1024;
const EPOCH = /^[a-f0-9]{32}$/;
const PEER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const EDIT_FIELDS = "('archived','pinned','title')";
const newLink = "NEW.by_kind='human' AND NEW.relation IN ('sent','saved') AND NEW.secret=0 AND NEW.action=0";
const oldLink = newLink.replaceAll("NEW.", "OLD.");
function queueMarks(target: string) {
  return `INSERT OR IGNORE INTO board_marks SELECT id,key,field,value,stamp,device FROM marks WHERE key=${target} AND field IN ${EDIT_FIELDS};
    DELETE FROM board_journal WHERE kind='mark' AND ref IN (SELECT id FROM board_marks WHERE key=${target});
    INSERT OR IGNORE INTO board_journal(kind,ref) SELECT 'mark',id FROM board_marks WHERE key=${target};`;
}

/** Extension tables keep the old database, ids and user_version intact. Old writers feed the same journal. */
function initialize(store: LinksStore) {
  if (store.db.query("SELECT 1 FROM sqlite_master WHERE name='board_identity'").get()) return;
  write(store.db, () => {
    if (store.db.query("SELECT 1 FROM sqlite_master WHERE name='board_identity'").get()) return;
    store.db.exec(`
      CREATE TABLE board_identity(epoch TEXT PRIMARY KEY);
      CREATE TABLE board_journal(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,ref TEXT NOT NULL, UNIQUE(kind,ref));
      CREATE TABLE board_cursors(peer TEXT PRIMARY KEY,epoch TEXT NOT NULL,pos INTEGER NOT NULL);
      CREATE TABLE board_old_epochs(peer TEXT NOT NULL,epoch TEXT NOT NULL,PRIMARY KEY(peer,epoch));
      CREATE TABLE board_origins(device TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE board_offers(peer TEXT NOT NULL,post TEXT NOT NULL,available INTEGER NOT NULL,retry_at INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(peer,post));
      CREATE INDEX board_offers_post ON board_offers(post);
      CREATE TABLE board_chunks(peer TEXT NOT NULL,post TEXT NOT NULL,hash TEXT NOT NULL,off INTEGER NOT NULL,data BLOB NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(peer,post,hash,off));
      CREATE INDEX board_chunks_post ON board_chunks(post);
      CREATE TABLE board_checked(post TEXT NOT NULL,hash TEXT NOT NULL,signature TEXT NOT NULL,PRIMARY KEY(post,hash));
      CREATE TABLE board_evicted(post TEXT PRIMARY KEY);
      CREATE TABLE board_marks(id TEXT PRIMARY KEY,key TEXT NOT NULL,field TEXT NOT NULL,value TEXT NOT NULL,stamp TEXT NOT NULL,device TEXT NOT NULL);
      CREATE INDEX board_marks_key ON board_marks(key);
      CREATE TRIGGER board_post AFTER INSERT ON posts BEGIN
        INSERT OR IGNORE INTO board_journal(kind,ref) VALUES('post',NEW.id);
        ${queueMarks("'post:'||NEW.thread")}
      END;
      CREATE TRIGGER board_availability AFTER UPDATE OF files_here ON posts WHEN OLD.files_here!=NEW.files_here BEGIN
        DELETE FROM board_journal WHERE kind='post' AND ref=NEW.id;
        INSERT OR IGNORE INTO board_journal(kind,ref) VALUES('post',NEW.id);
        DELETE FROM board_checked WHERE post=NEW.id;
        INSERT OR IGNORE INTO board_evicted(post) SELECT NEW.id WHERE NEW.files_here=0;
        UPDATE board_offers SET priority=0 WHERE post=NEW.id;
      END;
      CREATE TRIGGER board_link AFTER INSERT ON sightings WHEN ${newLink} BEGIN
        INSERT OR IGNORE INTO board_journal(kind,ref) VALUES('link',NEW.id);
        ${queueMarks("NEW.key")}
      END;
      CREATE TRIGGER board_mark AFTER INSERT ON marks WHEN NEW.field IN ${EDIT_FIELDS}
        AND (EXISTS(SELECT 1 FROM posts WHERE thread=substr(NEW.key,6) AND NEW.key LIKE 'post:%')
          OR EXISTS(SELECT 1 FROM sightings WHERE key=NEW.key AND ${eligibleLink})) BEGIN
        INSERT OR IGNORE INTO board_marks(id,key,field,value,stamp,device) VALUES(NEW.id,NEW.key,NEW.field,NEW.value,NEW.stamp,NEW.device);
        -- Re-offer the latest immutable data. A peer that aged out its own copy can recover it on an offline restore or pin.
        DELETE FROM board_journal WHERE kind='post' AND ref=(SELECT id FROM posts WHERE thread=substr(NEW.key,6) AND NEW.key LIKE 'post:%' ORDER BY at DESC,id DESC LIMIT 1);
        INSERT OR IGNORE INTO board_journal(kind,ref) SELECT 'post',id FROM posts WHERE thread=substr(NEW.key,6) AND NEW.key LIKE 'post:%' ORDER BY at DESC,id DESC LIMIT 1;
        DELETE FROM board_journal WHERE kind='link' AND ref=(SELECT id FROM sightings WHERE key=NEW.key AND ${eligibleLink} ORDER BY at DESC,id DESC LIMIT 1);
        INSERT OR IGNORE INTO board_journal(kind,ref) SELECT 'link',id FROM sightings WHERE key=NEW.key AND ${eligibleLink} ORDER BY at DESC,id DESC LIMIT 1;
        INSERT OR IGNORE INTO board_journal(kind,ref) VALUES('mark',NEW.id);
      END;
      CREATE TRIGGER board_drop_post AFTER DELETE ON posts BEGIN
        DELETE FROM board_journal WHERE kind='post' AND ref=OLD.id;
        DELETE FROM board_offers WHERE post=OLD.id;
        DELETE FROM board_chunks WHERE post=OLD.id;
        DELETE FROM board_checked WHERE post=OLD.id;
        DELETE FROM board_evicted WHERE post=OLD.id;
      END;
      CREATE TRIGGER board_drop_link AFTER DELETE ON sightings WHEN ${oldLink} BEGIN
        DELETE FROM board_journal WHERE kind='link' AND ref=OLD.id;
      END;
      INSERT INTO board_journal(kind,ref) SELECT 'post',id FROM posts ORDER BY rowid;
      INSERT INTO board_journal(kind,ref) SELECT 'link',id FROM sightings WHERE ${eligibleLink} ORDER BY rowid;
      INSERT INTO board_marks SELECT id,key,field,value,stamp,device FROM marks m WHERE field IN ${EDIT_FIELDS} AND
        (m.post_link_key IS NOT NULL OR EXISTS(SELECT 1 FROM posts WHERE m.key LIKE 'post:%' AND thread=substr(m.key,6))
          OR EXISTS(SELECT 1 FROM sightings s WHERE s.key=m.key AND ${eligibleLink})) ORDER BY stamp;
      INSERT INTO board_journal(kind,ref) SELECT 'mark',id FROM board_marks ORDER BY stamp;
    `);
    store.db.query("INSERT INTO board_identity VALUES(?)").run(randomBytes(16).toString("hex"));
  });
}

function cursor(store: LinksStore, peer: string) {
  const row = store.db.query("SELECT epoch,pos FROM board_cursors WHERE peer=?").get(peer) as { epoch: string; pos: number } | null;
  return { v: 1, epoch: row?.epoch ?? null, after: row?.pos ?? 0 };
}
function pull(store: LinksStore, input: Record<string, unknown>) {
  if (input.v !== 1 || (input.epoch !== null && !EPOCH.test(String(input.epoch)))) throw new Error("Unknown Board cursor.");
  return store.db.transaction(() => {
    const { epoch } = store.db.query("SELECT epoch FROM board_identity").get() as { epoch: string };
    const from = input.epoch === epoch ? integer(input.after) : 0;
    const result = { v: 1, epoch, from, next: from, more: false, records: [] as BoardRecord[] };
    let size = 192;
    // Bound both bytes and work. A page can advance past filtered historical entries with an empty records list.
    const rows = store.db.query("SELECT seq,kind,ref FROM board_journal WHERE seq>? ORDER BY seq LIMIT 512").all(from) as JournalEntry[];
    for (const row of rows) {
      const item = catalogRecord(store, row);
      if (item) {
        const added = Buffer.byteLength(JSON.stringify(item)) + 1;
        if (size + added > CATALOG_BYTES) break;
        result.records.push(item);
        size += added;
      }
      result.next = row.seq;
    }
    result.more = !!store.db.query("SELECT 1 FROM board_journal WHERE seq>? LIMIT 1").get(result.next);
    return result;
  })();
}

function clearPeer(store: LinksStore, peer: string) {
  for (const table of ["board_chunks", "board_offers", "board_cursors"]) store.db.query("DELETE FROM " + table + " WHERE peer=?").run(peer);
}

function restoreMarks(store: LinksStore, target: string) {
  store.db
    .query(
      "INSERT OR IGNORE INTO marks(id,key,field,value,stamp,device) SELECT id,key,field,value,stamp,device FROM board_marks WHERE key=?",
    )
    .run(target);
}
function applyRecord(store: LinksStore, peer: string, r: BoardRecord) {
  const { db } = store;
  if (r.t === "link") {
    const key = canonicalize(r.url)!.key;
    if (
      store.insertSighting({
        id: r.id,
        key,
        url: r.url,
        at: r.at,
        relation: r.relation,
        by: { kind: "human" },
        device: r.device,
        source: "board",
        label: r.title,
        note: r.note,
        secret: false,
        action: false,
      })
    ) {
      restoreMarks(store, key);
      store.recompute(key);
      store.recomputeState(key);
    }
    return;
  }
  if (r.t === "mark") {
    // Archive/delete and restore are ordered, reversible tombstones. Keep them after local retention removes the subject.
    db.query("INSERT OR IGNORE INTO board_marks(id,key,field,value,stamp,device) VALUES(?,?,?,?,?,?)").run(
      r.id,
      r.target,
      r.field,
      JSON.stringify(r.value),
      r.stamp,
      r.device,
    );
    if (r.linkKey) {
      if (store.posts.importArchive({ ...r, key: r.target, value: JSON.stringify(r.value) }, r.linkKey))
        store.posts.refreshAddress(r.linkKey);
      return;
    }
    if (r.target.startsWith("post:")) {
      if (!db.query("SELECT 1 FROM posts WHERE thread=? LIMIT 1").get(r.target.slice(5))) return;
    } else if (!db.query("SELECT 1 FROM sightings WHERE key=? AND " + eligibleLink).get(r.target)) return;
    if (
      db
        .query("INSERT OR IGNORE INTO marks(id,key,field,value,stamp,device) VALUES(?,?,?,?,?,?)")
        .run(r.id, r.target, r.field, JSON.stringify(r.value), r.stamp, r.device).changes
    ) {
      store.clock.observe(r.stamp);
      if (r.target.startsWith("post:")) store.posts.recomputeThread(r.target.slice(5));
      else store.recomputeState(r.target);
    }
    return;
  }
  // The origin owns its immutable version. A peer can advertise its own current byte availability separately.
  const files = r.files ? JSON.stringify(r.files) : null;
  const inserted = db
    .query(
      `INSERT OR IGNORE INTO posts
    (id,thread,kind,at,title,why,url,body,name,scope,place,files,entry,bytes,by_kind,by_json,device,link_key,open,source,files_here)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,'import',0)`,
    )
    .run(
      r.id,
      r.thread,
      r.kind,
      r.at,
      r.title,
      r.why ?? null,
      r.url ?? null,
      r.body ?? null,
      r.name ?? null,
      r.scope,
      r.place ?? null,
      files,
      r.entry ?? null,
      (r.files ?? []).reduce((n, f) => n + f.bytes, 0),
      r.by.kind,
      JSON.stringify(r.by),
      r.device,
      postLinkKey(r.kind, r.url),
    );
  if (inserted.changes) {
    restoreMarks(store, "post:" + r.thread);
    store.posts.recomputeThread(r.thread);
  }
  if (r.deviceName) db.query("INSERT OR IGNORE INTO board_origins(device,name) VALUES(?,?)").run(r.device, r.deviceName);
  if (
    r.kind === "file" &&
    db.query("SELECT 1 FROM posts WHERE id=? AND thread=? AND device=? AND files=?").get(r.id, r.thread, r.device, files)
  ) {
    db.query(
      `INSERT INTO board_offers(peer,post,available) VALUES(?,?,?) ON CONFLICT(peer,post) DO UPDATE
      SET available=excluded.available,retry_at=0 WHERE available!=excluded.available`,
    ).run(peer, r.id, r.available ? 1 : 0);
  }
}

function apply(store: LinksStore, peer: string, input: unknown) {
  const b = object(input);
  if (b.v !== 1 || !Array.isArray(b.records) || b.records.length > 512 || Buffer.byteLength(JSON.stringify(b)) > CATALOG_BYTES)
    throw new Error("Invalid Board catalog batch.");
  const epoch = stringId(b.epoch, EPOCH),
    from = integer(b.from),
    next = integer(b.next);
  if (next < from || b.records.length > next - from || typeof b.more !== "boolean") throw new Error("Invalid Board catalog range.");
  const records = b.records.map(record);
  const result = write(store.db, () => {
    const previous = cursor(store, peer);
    if (previous.epoch === epoch && next <= previous.after) return previous;
    if (previous.epoch !== epoch) {
      if (from !== 0 || store.db.query("SELECT 1 FROM board_old_epochs WHERE peer=? AND epoch=?").get(peer, epoch))
        throw new Error("The Board catalog epoch changed.");
      if (previous.epoch) store.db.query("INSERT OR IGNORE INTO board_old_epochs VALUES(?,?)").run(peer, previous.epoch);
      clearPeer(store, peer);
    } else if (from > previous.after) throw new Error("A preceding Board catalog batch is missing.");
    for (const item of records) applyRecord(store, peer, item);
    store.db.query("INSERT OR REPLACE INTO board_cursors(peer,epoch,pos) VALUES(?,?,?)").run(peer, epoch, next);
    return { v: 1, epoch, after: next };
  });
  return result;
}

/** A granted mobile reader chooses one thread. Its immutable file version and manifest must both match that choice. */
function selectedPost(store: LinksStore, input: Record<string, unknown>) {
  const thread = stringId(input.thread, THREAD_ID);
  const version = input.post === undefined ? null : stringId(input.post, POST_ID);
  const requestedFile = input.sha256 !== undefined || input.offset !== undefined;
  const hash = requestedFile ? stringId(input.sha256, HASH) : null;
  const offset = requestedFile ? integer(input.offset) : 0;
  if (requestedFile && !version) throw new Error("A Board file needs its posted version.");
  const lookup = () =>
    store.db
      .query(
        `SELECT p.id, t.title FROM threads t JOIN posts p ON p.thread=t.thread
    WHERE t.thread=? AND t.archived=0 AND t.kind!='note' AND p.id=coalesce(?,t.latest) AND p.kind!='note'`,
      )
      .get(thread, version) as { id: string; title: string | null } | null;
  const row = lookup();
  const item = row ? catalogRecord(store, { seq: 0, kind: "post", ref: row.id }) : null;
  if (requestedFile) {
    const absent = { v: 1, post: version!, sha256: hash!, offset, available: false, size: 0, data: "" };
    const chunk =
      item?.t === "post" && item.kind === "file" && item.available && item.files?.some((f) => f.sha256 === hash)
        ? readChunk(store, { post: version, sha256: hash, offset })
        : absent;
    return { v: 1, thread, chunk: chunk.available && !lookup() ? absent : chunk };
  }
  if (item?.t !== "post" || item.kind === "note") {
    if (!version && !store.db.query("SELECT 1 FROM threads WHERE thread=?").get(thread)) nudgeBoard(store.db.filename);
    return { v: 1, thread, found: false, post: null };
  }
  if (item.kind === "file" && !item.available) preferFile(store,item.id);
  const files = item.files ?? [];
  return {
    v: 1,
    thread,
    found: true,
    post: {
      t: "post",
      id: item.id,
      thread,
      kind: item.kind,
      title: row?.title ? scrubText(row.title).slice(0, 120) : item.title,
      why: item.why,
      url: item.url,
      entry: item.entry,
      files,
      device: item.device,
      deviceName: item.deviceName,
      available: item.kind === "link" || item.available,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      at: item.at,
    },
  };
}

export function boardSync(store: LinksStore, op: string, input: unknown = {}) {
  initialize(store);
  const r = object(input);
  if (op === "post") return selectedPost(store, r);
  if (op === "pull") return pull(store, r);
  if (op === "read") return readChunk(store, r);
  if (op === "peers") {
    const peers = store.db
      .query("SELECT peer FROM board_cursors UNION SELECT peer FROM board_offers UNION SELECT peer FROM board_chunks ORDER BY peer")
      .all() as { peer: string }[];
    return { v: 1, peers: peers.map((p) => p.peer) };
  }
  const peer = stringId(r.peer, PEER);
  switch (op) {
    case "cursor":
      return cursor(store, peer);
    case "apply":
      return apply(store, peer, r.batch);
    case "want":
      return wants(store, peer);
    case "put":
      return putChunk(store, peer, r.chunk);
    case "forget":
      write(store.db, () => {
        clearPeer(store, peer);
        store.db.query("DELETE FROM board_old_epochs WHERE peer=?").run(peer);
      });
      return { v: 1, forgotten: true };
    default:
      throw new Error("Unknown Board sync operation.");
  }
}
