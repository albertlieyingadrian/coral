/**
 * Where posts are kept: rows in the store (`posts`, `threads`, `uses`) and files in a folder
 * beside it, one folder per post, named by the post's id.
 *
 * - A post row is written once. `threads` is derived from the posts and the marks people made on
 *   them, by recomputeThread alone, so it can always be rebuilt.
 * - A post's files are checked and written to a temporary folder first, then renamed into place
 *   while the store's write lock is held, so two programs taking in the same record never leave
 *   half a folder or lose one.
 * - Retention clears what the rules no longer keep (retention.ts). Folders are removed after the
 *   rows change, and a folder no row claims is removed an hour later, so a crash between the two
 *   leaves nothing behind for long.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RECORD_ID } from "@hraness/coral/drop";
import { parse as parseStamp } from "@hraness/coral/hlc";
import { write } from "@hraness/coral/sqlite";
import {
  POST_NAME,
  LINK_SHARE_SCHEMA,
  PostError,
  checkPost,
  credentialIn,
  linkedThread,
  postLinkKey,
  threadOf,
  type PostFile,
  type PostInput,
  type PostKind,
  type PostMarkField,
  type PostRow,
  type PostView,
} from "./posts.ts";
import { sharedUrl } from "./board-records.ts";
import { cutoff } from "./retention.ts";
import type { PanelAction } from "./records.ts";
import { nudgeBoard } from "./board-wake.ts";
import { scrubText } from "./scrub.ts";
import type { LinksStore } from "./store.ts";
import type { Principal } from "./types.ts";

/** The key a thread's marks are kept under, beside links' marks. A link's key is an address, so the two never meet. */
export const postKey = (thread: string) => `post:${thread}`;
export const isPostKey = (key: string) => key.startsWith("post:");

/** A repeat share keeps the opened state of its address. */
export function newLinkCard(schema: number): string {
  if (schema < LINK_SHARE_SCHEMA) return "1";
  return `(p.link_key IS NULL OR NOT EXISTS (
    SELECT 1 FROM posts newer JOIN threads other ON other.thread=newer.thread AND other.latest=newer.id
    WHERE newer.link_key=p.link_key AND (other.opened_at IS NOT NULL OR (other.archived=0 AND (newer.at,newer.id) > (p.at,p.id)))
  ))`;
}

/** A folder no row claims is removed once it is this old: long enough for any write in progress. */
const ORPHAN_MS = 36e5;
/** One open in this long counts once. */
const OPEN_EVERY_MS = 36e5;

export interface PostPrune {
  /** Posts that left: archived ones past their time and old notes. */
  posts: number;
  /** Posts whose files left. */
  files: number;
  bytes: number;
  uses: number;
  /** Post ids whose folders go once the rows are committed. */
  folders: string[];
}

export interface PostFilter {
  /** Only this scope; null for notes about the whole Mac. Undefined means every scope. */
  scope?: string | null;
  /** Also notes about the whole Mac, with `scope`. */
  global?: boolean;
  kinds?: PostKind[];
  /** Newest version at or after this ISO time. */
  since?: string;
  words?: string[];
  /** Archived ones too. */
  all?: boolean;
  /** Only archived ones. */
  archived?: boolean;
  session?: string;
  /** Only posts from this OH session. */
  ohSession?: string;
  limit?: number;
  /** Pinned ones first. */
  pinnedFirst?: boolean;
}

export interface Use {
  id: string;
  at: string;
  /** Read posts (`brief`, `show`, `copy`), or asked OH to show a post or close its tab (`open`, `close`). */
  what: "brief" | "show" | "copy" | "open" | "close" | `panel-${PanelAction}`;
  by: Principal;
  session?: string;
  /** The OH session that asked, for `open` and `close`. */
  ohSession?: string;
  scope?: string | null;
  post?: string;
  shown?: number;
}

type LinkShare = Pick<PostRow, "id" | "at" | "why" | "by_json" | "device" | "place">;

const DAY = 864e5;

/** The folder posts' files go in refused a write: this session may not change the store. */
export class FilesRefusedError extends Error {
  constructor(readonly path: string, cause: unknown) {
    super(`This session may not write ${path}.`, { cause });
  }
}

const REFUSED = new Set(["EPERM", "EACCES", "EROFS"]);
const refused = (error: unknown) => REFUSED.has((error as { code?: string } | null)?.code ?? "");

export class PostStore {
  constructor(private readonly store: LinksStore, readonly filesDir: string | null) {}

  private get db() {
    return this.store.db;
  }

  /** False on a store opened to read before anything upgraded it: it has no posts yet. */
  get available(): boolean {
    return this.store.schema >= 4;
  }

  // ---- writing ----

  /**
   * Add a post. `read` gives a file's bytes: from the command's own files, or from the drop
   * folder. Every file is checked against the size and hash the post lists before anything is
   * written. Returns false when the post was already there.
   */
  add(input: PostInput, source: "cli" | "drop" | "import" | "page", read: (f: PostFile) => Uint8Array = () => {
    throw new PostError("The post's files are missing.");
  }): { created: boolean; thread: string } {
    const p = checkPost(input);
    const thread = threadOf(p.id, p.name, p.scope);
    if (this.has(p.id)) return { created: false, thread };
    if (p.name) this.sameClass(thread, p.kind, p.name);
    let staged: string | null = null;
    if (p.kind === "file") {
      this.root(true); // a folder that can't hold files fails here, before the files are read
      const files = p.files!.map((f) => {
        const data = read(f);
        if (data.byteLength !== f.bytes || createHash("sha256").update(data).digest("hex") !== f.sha256) throw new PostError(`${f.path} does not match the post.`);
        return { path: f.path, data };
      });
      const refused = credentialIn(files);
      if (refused) throw new PostError(refused);
      staged = this.stage(p.id, files);
    }
    try {
      const created = write(this.db, () => {
        if (this.has(p.id)) return false;
        if (p.name) this.sameClass(thread, p.kind, p.name); // again under the lock, before the files move
        if (staged) {
          const target = join(this.root(true)!, p.id);
          // A folder here without a row was left by an apply that did not finish.
          rmSync(target, { recursive: true, force: true });
          renameSync(staged, target);
        }
        this.db
          .query(
            `INSERT INTO posts (id, thread, kind, at, title, why, url, body, name, scope, place, folder, files, entry, bytes, open,
               by_kind, by_json, session, oh_session, device, source, files_here, link_key)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            p.id, thread, p.kind, p.at, p.title, p.why ?? null, p.url ?? null, p.body ?? null, p.name ?? null, p.scope, p.place ?? null,
            p.folder ?? null, p.files ? JSON.stringify(p.files) : null, p.entry ?? null, (p.files ?? []).reduce((n, f) => n + f.bytes, 0),
            p.open ? 1 : 0, p.by.kind, JSON.stringify(p.by), p.session ?? null, p.ohSession ?? null, this.store.device.id, source, staged ? 1 : 0,
            postLinkKey(p.kind, p.url),
          );
        this.recomputeThread(thread);
        // `post --open` asks OH to show it, as `oh-board open` does. A copy from another device
        // asks nothing here.
        if (p.open && p.kind !== "note" && source !== "import")
          this.recordUse({ id: p.id, at: p.at, what: "open", by: p.by, session: p.session, ohSession: p.ohSession, scope: p.scope,
            post: thread });
        return true;
      });
      if (created && source !== "import") nudgeBoard(this.db.filename);
      return { created, thread };
    } finally {
      if (staged) rmSync(staged, { recursive: true, force: true }); // gone already when it was placed
    }
  }

  /**
   * A name holds notes or posts, never both. Otherwise a note's retention would take a post's
   * files with it, and a note would stand in a post's place on the person's list.
   */
  private sameClass(thread: string, kind: PostKind, name: string): void {
    const other = this.db.query("SELECT kind FROM posts WHERE thread = ? ORDER BY at DESC,id DESC LIMIT 1").get(thread) as { kind: PostKind } | null;
    if (other && (other.kind === "note") !== (kind === "note"))
      throw new PostError(`${name} already names ${other.kind === "note" ? "a note" : "a post"} here. Give this ${kind === "note" ? "note" : "post"} another name.`);
  }

  /**
   * The folder posts' files are kept in, made on first use. Null when this store keeps none.
   * Something other than a folder there (a file, or a link to a folder) is refused, not followed.
   */
  private root(create: boolean): string | null {
    if (!this.filesDir) {
      if (create) throw new PostError("This store keeps no files.");
      return null;
    }
    const st = lstatSync(this.filesDir, { throwIfNoEntry: false });
    if (!st) {
      if (!create) return null;
      try {
        mkdirSync(this.filesDir, { recursive: true, mode: 0o700 });
      } catch (error) {
        throw refused(error) ? new FilesRefusedError(this.filesDir, error) : error;
      }
    } else if (!st.isDirectory())
      throw new Error(`Board keeps posts' files in ${this.filesDir}, and something other than a folder is there. Move it aside and Board makes the folder again.`);
    return this.filesDir;
  }

  /** Write a post's files to a folder of their own, not yet in place. */
  private stage(id: string, files: { path: string; data: Uint8Array }[]): string {
    const dir = join(this.root(true)!, `.tmp-${id}-${process.pid}`);
    try {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      throw refused(error) ? new FilesRefusedError(dir, error) : error;
    }
    let path = "";
    try {
      for (const f of files) {
        path = f.path;
        const target = join(dir, f.path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, f.data, { mode: 0o600, flag: "wx" });
      }
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      // checkPost refuses paths that meet; this catches any it missed, as a fault in the post.
      if (["EEXIST", "ENOTDIR", "EISDIR"].includes((error as { code?: string } | null)?.code ?? ""))
        throw new PostError(`${path} meets another of the post's paths on this Mac: two names for one file, or a file where a folder goes. Rename one.`);
      throw error;
    }
    return dir;
  }

  has(id: string): boolean {
    return !!this.db.query("SELECT 1 FROM posts WHERE id = ?").get(id);
  }

  /** Install a complete, checked manifest under the caller's write lock. A reader only sees it after commit. */
  placeSyncedFiles(id: string, files: { path: string; data: Uint8Array }[]): void {
    const staged = this.stage(id, files);
    try {
      const target = join(this.root(true)!, id);
      // A previous process may have placed the files just before its transaction rolled back.
      rmSync(target, { recursive: true, force: true });
      renameSync(staged, target);
      this.db.query("UPDATE posts SET files_here=1 WHERE id=?").run(id);
    } finally {
      rmSync(staged, { recursive: true, force: true });
    }
  }

  /**
   * Record what someone did to a thread. `made` is for a change made earlier and applied now, as
   * for a link's marks. Returns false when nothing was recorded: an open within the hour.
   */
  mark(thread: string, field: PostMarkField, value: unknown, made?: { id: string; stamp: string }): boolean {
    let clean: unknown;
    if (field === "archived" || field === "pinned") clean = value === true;
    else if (field === "title") clean = typeof value === "string" && value.trim() ? scrubText(value.trim()).slice(0, 120) : null;
    else {
      const at = typeof value === "string" ? Date.parse(value) : NaN;
      if (Number.isNaN(at)) throw new PostError("opened is not a time");
      // Never ahead of now: a post's files stay for a while after its last open.
      clean = new Date(Math.min(at, this.store.now().getTime())).toISOString();
    }
    const changed = write(this.db, () => {
      if (field === "opened") {
        const last = this.db.query("SELECT value FROM marks WHERE key = ? AND field = 'opened' ORDER BY value DESC LIMIT 1").get(postKey(thread)) as { value: string } | null;
        if (last && Math.abs(Date.parse(JSON.parse(last.value)) - Date.parse(clean as string)) < OPEN_EVERY_MS) {
          const addressAt = (at: string) => this.db.query("SELECT kind,url FROM posts WHERE thread=? AND at<=? ORDER BY at DESC,id DESC LIMIT 1")
            .get(thread, at) as { kind: PostKind; url: string | null } | null;
          const previous = addressAt(JSON.parse(last.value));
          const current = addressAt(clean as string);
          if (postLinkKey(previous?.kind, previous?.url) === postLinkKey(current?.kind, current?.url)) return false;
        }
      }
      const stamp = made?.stamp ?? this.store.clock.tick();
      if (made) this.store.clock.observe(made.stamp);
      // Keep a public address with an archive mark so pruning its source cannot undo the archive.
      const address = field === "archived" ? this.publicAddressAt(thread, stamp) : null;
      const result = this.db.query("INSERT OR IGNORE INTO marks (id, key, field, value, stamp, device, post_link_key) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(made?.id ?? stamp, postKey(thread), field, JSON.stringify(clean), stamp, this.store.device.id, address);
      if (result.changes) this.recomputeThread(thread);
      return !!result.changes;
    });
    if (changed && field !== "opened") nudgeBoard(this.db.filename);
    return changed;
  }

  /** The post version at the time of an action gives ordinary v1 thread marks their address. */
  private threadMarks(thread: string, address: string | null | undefined): { field: string; value: string; stamp: string }[] {
    const ordinary = "SELECT field,value,stamp,id FROM marks WHERE key=?";
    if (!address) return this.db.query(ordinary + " ORDER BY stamp,id").all(postKey(thread)) as ReturnType<PostStore["threadMarks"]>;
    return this.db.query(`
      ${ordinary} AND field IN ('title','pinned')
      UNION ALL
      SELECT field,value,stamp,id FROM marks WHERE post_link_key=?
      UNION
      SELECT m.field,m.value,m.stamp,m.id FROM (SELECT DISTINCT thread FROM posts WHERE link_key=?) share
      JOIN marks m ON m.key='post:'||share.thread
      WHERE m.field IN ('archived','pinned','opened') AND m.post_link_key IS NULL AND (
        SELECT p.link_key FROM posts p WHERE p.thread=share.thread
          AND p.at <= CASE WHEN m.field='opened' THEN json_extract(m.value,'$')
            ELSE strftime('%Y-%m-%dT%H:%M:%fZ',CAST(substr(m.stamp,1,13) AS INTEGER)/1000.0,'unixepoch') END
        ORDER BY p.at DESC,p.id DESC LIMIT 1
      )=?
      ORDER BY stamp,id`).all(postKey(thread), address, address, address) as ReturnType<PostStore["threadMarks"]>;
  }

  /** Recompute a thread and the affected shares from posts and marks. */
  recomputeThread(thread: string, refreshShares = true): void {
    const linkKey = this.store.schema >= LINK_SHARE_SCHEMA ? "link_key" : "NULL AS link_key";
    const posts = this.db.query(`SELECT id, kind, at, scope, name, ${linkKey} FROM posts WHERE thread = ? ORDER BY at, id`).all(thread) as
      Pick<PostRow, "id" | "kind" | "at" | "scope" | "name" | "link_key">[];
    if (!posts.length) {
      this.db.query("DELETE FROM threads WHERE thread = ?").run(thread);
      return;
    }
    const latest = posts.at(-1)!;
    let archived = false;
    let archivedMs = 0;
    let pinned = false;
    let title: string | null = null;
    const opened: string[] = [];
    for (const m of this.threadMarks(thread, latest.link_key)) {
      const value = JSON.parse(m.value);
      if (m.field === "archived") {
        archived = value === true;
        archivedMs = parseStamp(m.stamp)?.ms ?? 0;
      } else if (m.field === "pinned") pinned = value === true;
      else if (m.field === "title") title = typeof value === "string" && value ? value : null;
      else if (m.field === "opened" && typeof value === "string") opened.push(value);
    }
    // A version posted after the person archived the thread brings it back.
    const isArchived = archived && archivedMs >= Date.parse(latest.at);
    opened.sort();
    this.db
      .query(
        `INSERT OR REPLACE INTO threads (thread, latest, kind, scope, name, versions, first_at, last_at, archived, archived_at, pinned, title, opened_at, first_opened_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        thread, latest.id, latest.kind, latest.scope, latest.name, posts.length, posts[0]!.at, latest.at, isArchived ? 1 : 0,
        isArchived ? new Date(archivedMs).toISOString() : null, pinned ? 1 : 0, title, opened.at(-1) ?? null, opened[0] ?? null,
      );

    if (refreshShares && this.store.schema >= LINK_SHARE_SCHEMA &&
        this.db.query("SELECT 1 FROM marks WHERE key=? AND field<>'title' LIMIT 1").get(postKey(thread))) {
      const peers = this.db.query(`SELECT DISTINCT other.thread FROM posts origin
        JOIN posts share ON share.link_key=origin.link_key
        JOIN threads other ON other.latest=share.id
        WHERE origin.thread=? AND other.thread<>?`).all(thread, thread) as { thread: string }[];
      for (const peer of peers) this.recomputeThread(peer.thread, false);
    }
  }

  private publicAddressAt(thread: string, stamp: string): string | null {
    const time = parseStamp(stamp)?.ms;
    if (time === undefined) return null;
    const version = this.db.query("SELECT kind,url FROM posts WHERE thread=? AND at<=? ORDER BY at DESC,id DESC LIMIT 1")
      .get(thread, new Date(time).toISOString()) as Pick<PostRow, "kind" | "url"> | null;
    return version?.kind === "link" ? postLinkKey("link", sharedUrl(version.url)) : null;
  }

  /** Store a durable archive from a backup or a paired device. An older copy may lack its address. */
  importArchive(mark: { id: string; key: string; value: string; stamp: string; device: string }, address: string): boolean {
    const result = this.db.query(`INSERT INTO marks(id,key,field,value,stamp,device,post_link_key) VALUES(?,?,'archived',?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET post_link_key=excluded.post_link_key
        WHERE marks.post_link_key IS NULL AND marks.field='archived' AND marks.key=excluded.key
          AND marks.stamp=excluded.stamp AND marks.value=excluded.value AND marks.device=excluded.device`)
      .run(mark.id, mark.key, mark.value, mark.stamp, mark.device, address);
    if (!result.changes) return false;
    this.store.clock.observe(mark.stamp);
    this.offerArchive(mark.id);
    return true;
  }

  /** Relay an archive even when the device no longer has its original post. */
  private offerArchive(id: string): void {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE name='board_journal'").get()) return;
    this.db.query(`INSERT OR IGNORE INTO board_marks(id,key,field,value,stamp,device)
      SELECT id,key,field,value,stamp,device FROM marks WHERE id=? AND post_link_key IS NOT NULL`).run(id);
    this.db.query("DELETE FROM board_journal WHERE kind='mark' AND ref=?").run(id);
    this.db.query("INSERT INTO board_journal(kind,ref) VALUES('mark',?)").run(id);
  }

  /** Refresh known cards when a paired archive arrives on its own. */
  refreshAddress(address: string): void {
    const shares = this.db.query("SELECT t.thread FROM posts p JOIN threads t ON t.latest=p.id WHERE p.link_key=?")
      .all(address) as { thread: string }[];
    for (const share of shares) this.recomputeThread(share.thread, false);
  }

  /** Derive every thread again. */
  rebuildThreads(): void {
    this.db.exec("DELETE FROM threads");
    for (const { thread } of this.db.query("SELECT DISTINCT thread FROM posts").all() as { thread: string }[]) this.recomputeThread(thread, false);
  }

  /**
   * Record that a session read posts, or asked OH to show or close one: the report counts them, and
   * OH reads the asks (events.ts). Applying the same use twice adds one row.
   */
  recordUse(u: Use): void {
    this.db
      .query("INSERT OR IGNORE INTO uses (id, at, what, by_kind, app, session, scope, post, shown, oh_session) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(u.id, u.at, u.what, u.by.kind, u.by.app ?? null, u.session ?? null, u.scope ?? null, u.post ?? null, u.shown ?? 0, u.ohSession ?? null);
  }

  // ---- retention ----

  /**
   * Apply posts' retention inside the store's prune, which holds the write lock. Folders are
   * removed by removeFolders once the rows are committed.
   */
  prune(now: Date): PostPrune {
    const r = this.store.retention;
    const out: PostPrune = { posts: 0, files: 0, bytes: 0, uses: 0, folders: [] };
    // A pin keeps a post or note, archived or not, until it is unpinned.
    const leaving = this.db
      .query("SELECT thread FROM threads WHERE pinned = 0 AND ((archived = 1 AND archived_at < ?) OR (kind = 'note' AND last_at < ?))")
      .all(cutoff(now, r.archivedDays), cutoff(now, r.notesDays)) as { thread: string }[];
    const affected = new Set<string>();
    for (const { thread } of leaving) {
      const legacy = this.db.query("SELECT id,stamp FROM marks WHERE key=? AND field='archived' AND post_link_key IS NULL")
        .all(postKey(thread)) as { id: string; stamp: string }[];
      for (const mark of legacy) {
        const address = this.publicAddressAt(thread, mark.stamp);
        if (address) {
          this.db.query("UPDATE marks SET post_link_key=? WHERE id=?").run(address, mark.id);
          this.offerArchive(mark.id);
        }
      }
      for (const p of this.db.query("SELECT id, bytes, files_here, link_key FROM posts WHERE thread = ?").all(thread) as
        Pick<PostRow, "id" | "bytes" | "files_here" | "link_key">[]) {
        if (p.link_key) affected.add(p.link_key);
        out.posts++;
        if (p.files_here) {
          out.files++;
          out.bytes += p.bytes;
          out.folders.push(p.id);
        }
      }
      this.db.query("DELETE FROM posts WHERE thread = ?").run(thread);
      this.db.query("DELETE FROM marks WHERE key = ? AND post_link_key IS NULL").run(postKey(thread));
      this.db.query("DELETE FROM threads WHERE thread = ?").run(thread);
    }
    for (const address of affected) this.refreshAddress(address);
    // Files: the newest version's stay filesDays after the last open (or the post), unless the
    // thread is pinned; an earlier version's stay versionDays after the next one arrived.
    const held = this.db
      .query(
        `SELECT v.id, v.at, v.bytes, v.next_at, t.latest, t.pinned, t.opened_at FROM (
           SELECT id, thread, at, bytes, files_here, lead(at) OVER (PARTITION BY thread ORDER BY at, id) AS next_at FROM posts
         ) v JOIN threads t ON t.thread = v.thread WHERE v.files_here = 1`,
      )
      .all() as { id: string; at: string; bytes: number; next_at: string | null; latest: string; pinned: number; opened_at: string | null }[];
    const free = (p: (typeof held)[number]) => {
      this.db.query("UPDATE posts SET files_here = 0 WHERE id = ?").run(p.id);
      out.files++;
      out.bytes += p.bytes;
      out.folders.push(p.id);
    };
    const kept: { p: (typeof held)[number]; pinned: boolean; used: number }[] = [];
    for (const p of held) {
      const newest = p.id === p.latest;
      const used = newest ? Math.max(Date.parse(p.at), p.opened_at ? Date.parse(p.opened_at) : 0) : Date.parse(p.next_at ?? p.at);
      const until = newest ? (p.pinned ? Infinity : used + r.filesDays * DAY) : used + r.versionDays * DAY;
      if (until < now.getTime()) free(p);
      else kept.push({ p, pinned: newest && !!p.pinned, used });
    }
    // Then the least recently used leave first while all of them take more than the limit, pinned ones last.
    let total = kept.reduce((n, k) => n + k.p.bytes, 0);
    const limit = r.filesMB * 1e6;
    kept.sort((a, b) => Number(a.pinned) - Number(b.pinned) || a.used - b.used || (a.p.id < b.p.id ? -1 : 1));
    for (const k of kept) {
      if (total <= limit) break;
      free(k.p);
      total -= k.p.bytes;
    }
    out.uses = this.db.query("DELETE FROM uses WHERE at < ?").run(cutoff(now, r.researchDays)).changes;
    return out;
  }

  /**
   * Remove the folders of posts whose files left, and any folder no post claims that is over an
   * hour old. A folder that can't be removed now is no post's any more, so a later pass removes it.
   */
  removeFolders(ids: string[], now: Date): void {
    let root: string | null;
    try {
      root = this.root(false);
    } catch {
      return; // not a folder; posting says so
    }
    if (!root) return;
    for (const id of ids) if (RECORD_ID.test(id)) rmSync(join(root, id), { recursive: true, force: true });
    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      return;
    }
    const claimed = this.db.query("SELECT 1 FROM posts WHERE id = ? AND files_here = 1");
    for (const name of names) {
      const staging = /^\.tmp-([0-9a-f]{16})-\d+$/.test(name);
      if (!staging && !RECORD_ID.test(name)) continue; // not ours
      if (!staging && claimed.get(name)) continue;
      const st = lstatSync(join(root, name), { throwIfNoEntry: false });
      if (st && now.getTime() - st.mtimeMs > ORPHAN_MS) rmSync(join(root, name), { recursive: true, force: true });
    }
  }

  // ---- reading ----

  /** The folder a post's files are in, when this device has them. */
  folderOf(p: Pick<PostRow, "id" | "files_here">): string | null {
    return p.files_here && this.filesDir ? join(this.filesDir, p.id) : null;
  }

  /** One version's files, for the file viewer: null when there is no such post or it holds no files. */
  filesOf(id: string): { title: string; files: PostFile[]; folder: string | null } | null {
    if (!this.available) return null;
    const r = this.db
      .query("SELECT p.id, p.files, p.files_here, coalesce(nullif(t.title, ''), p.title) AS title FROM posts p LEFT JOIN threads t ON t.thread = p.thread WHERE p.id = ?")
      .get(id) as { id: string; files: string | null; files_here: number; title: string } | null;
    if (!r?.files) return null;
    return { title: r.title, files: JSON.parse(r.files) as PostFile[], folder: this.folderOf(r) };
  }

  private toView(r: PostRow & { versions: number; thread_first: string; archived: number; pinned: number; custom_title: string | null; opened_at: string | null; session_title: string | null }): PostView {
    const shares = r.link_key ? (this.db.query("SELECT count(*) AS n FROM posts WHERE link_key=?").get(r.link_key) as { n: number }).n : undefined;
    return {
      thread: r.thread, id: r.id, kind: r.kind, title: r.custom_title || r.title, why: r.why, url: r.kind === "page" && r.device !== this.store.device.id ? null : r.url, body: r.body, name: r.name,
      scope: r.scope, place: r.place, folder: r.folder, files: r.files ? JSON.parse(r.files) : [], entry: r.entry, bytes: r.bytes,
      filesHere: !!r.files_here, open: !!r.open, by: JSON.parse(r.by_json), session: r.session, ohSession: r.oh_session,
      sessionTitle: r.session_title, device: r.device, at: r.at, firstAt: r.thread_first, versions: r.versions, shares, archived: !!r.archived,
      pinned: !!r.pinned, openedAt: r.opened_at,
    };
  }

  linkShares(post: PostView): LinkShare[] {
    const key = postLinkKey(post.kind, post.url);
    if (!key || this.store.schema < LINK_SHARE_SCHEMA) return [];
    return this.db.query("SELECT id,at,why,by_json,device,place FROM posts WHERE link_key=? ORDER BY at DESC,id DESC LIMIT 40").all(key) as LinkShare[];
  }

  /** A repeat share can reuse the first permalink in this store, including on an older paired device. */
  shareThread(kind: PostKind, url: string | null | undefined, thread: string, name?: string | null): string {
    const key = postLinkKey(kind, url);
    if (name || !key || this.store.schema < LINK_SHARE_SCHEMA) return thread;
    const first = this.db.query(`SELECT p.thread FROM posts p JOIN threads t ON t.thread=p.thread AND t.latest=p.id
      WHERE p.link_key=? AND p.name IS NULL AND t.archived=0 ORDER BY p.at,p.id LIMIT 1`).get(key) as { thread: string } | null;
    return first?.thread ?? thread;
  }

  private static readonly VIEW_COLUMNS = `SELECT p.*, t.versions, t.first_at AS thread_first, t.archived, t.pinned, t.title AS custom_title, t.opened_at, ss.title AS session_title`;
  private static readonly VIEW = PostStore.VIEW_COLUMNS + " FROM threads t JOIN posts p ON p.id = t.latest LEFT JOIN sessions ss ON ss.id = p.session";

  view(thread: string, version?: string | null): PostView | null {
    if (!this.available) return null;
    const r = version
      ? this.db.query(PostStore.VIEW_COLUMNS + " FROM threads t JOIN posts p ON p.thread=t.thread LEFT JOIN sessions ss ON ss.id=p.session WHERE t.thread=? AND p.id=?").get(thread,version)
      : this.db.query(`${PostStore.VIEW} WHERE t.thread = ?`).get(thread);
    return r ? this.toView(r as Parameters<PostStore["toView"]>[0]) : null;
  }

  /** Every version of a thread, newest first. */
  versions(thread: string): (PostRow & { folderPath: string | null })[] {
    if (!this.available) return [];
    return (this.db.query("SELECT * FROM posts WHERE thread = ? ORDER BY at DESC, id DESC").all(thread) as PostRow[]).map((r) => ({ ...r, folderPath: this.folderOf(r) }));
  }

  list(f: PostFilter = {}): PostView[] {
    if (!this.available) return [];
    const { where, args } = this.filter(f);
    const order = f.pinnedFirst ? "pinned DESC, at DESC" : "at DESC";
    const eligible = `${PostStore.VIEW}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`;
    const cards = this.groupsLinks(f)
      ? `SELECT * FROM (SELECT eligible.*, row_number() OVER (
          PARTITION BY coalesce(link_key,'post:'||thread) ORDER BY pinned DESC,at DESC,id DESC
        ) AS share_rank FROM (${eligible}) eligible) WHERE share_rank=1`
      : eligible;
    const rows = this.db
      .query(`SELECT * FROM (${cards}) ORDER BY ${order},thread LIMIT ?`)
      .all(...args, f.limit ?? 25) as any[];
    return rows.map((r) => this.toView(r));
  }

  /** How many posts `list` would find without a limit. */
  count(f: PostFilter = {}): number {
    if (!this.available) return 0;
    const { where, args } = this.filter(f);
    const subject = this.groupsLinks(f) ? "DISTINCT coalesce(p.link_key,'post:'||t.thread)" : "*";
    return (this.db.query(`SELECT count(${subject}) AS n FROM threads t JOIN posts p ON p.id = t.latest${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`).get(...args) as { n: number }).n;
  }

  private groupsLinks(f: PostFilter): boolean {
    return this.store.schema >= LINK_SHARE_SCHEMA && (!f.kinds?.length || f.kinds.includes("link"));
  }

  private filter(f: PostFilter): { where: string[]; args: (string | number | null)[] } {
    const where: string[] = [];
    const args: (string | number | null)[] = [];
    if (f.scope !== undefined) {
      if (f.scope === null) where.push("t.scope IS NULL");
      else {
        where.push(f.global ? "(t.scope = ? OR t.scope IS NULL)" : "t.scope = ?");
        args.push(f.scope);
      }
    }
    if (f.kinds?.length) {
      where.push(`t.kind IN (${f.kinds.map(() => "?").join(", ")})`);
      args.push(...f.kinds);
    }
    if (f.since) {
      where.push("t.last_at >= ?");
      args.push(f.since);
    }
    if (f.archived) where.push("t.archived = 1");
    else if (!f.all) where.push("t.archived = 0");
    if (f.session) {
      where.push("p.session = ?");
      args.push(f.session);
    }
    if (f.ohSession) {
      where.push("p.oh_session = ?");
      args.push(f.ohSession);
    }
    for (const w of f.words ?? []) {
      const like = `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push("(p.title LIKE ? ESCAPE '\\' OR coalesce(p.why, '') LIKE ? ESCAPE '\\' OR coalesce(p.body, '') LIKE ? ESCAPE '\\' OR coalesce(p.name, '') LIKE ? ESCAPE '\\' OR coalesce(p.place, '') LIKE ? ESCAPE '\\' OR coalesce(t.title, '') LIKE ? ESCAPE '\\' OR coalesce(p.url, '') LIKE ? ESCAPE '\\')");
      args.push(like, like, like, like, like, like, like);
    }
    return { where, args };
  }

  /** How many posts a session made since a time, for the reminder to update a named post instead. */
  postedBy(session: string, since: string): number {
    if (!this.available) return 0;
    return (this.db.query("SELECT count(*) AS n FROM posts WHERE session = ? AND at >= ? AND kind != 'note'").get(session, since) as { n: number }).n;
  }

  /**
   * Find a post by what a person or agent typed: its name in this scope, the start of its id (six
   * characters or more), or a name used in one other scope. A version's id finds that version.
   */
  resolve(ref: string, scope: string | null): { thread: string; version?: string } | null {
    if (!this.available) return null;
    const thread = linkedThread(ref.trim());
    if (thread) return this.db.query("SELECT thread FROM threads WHERE thread = ?").get(thread) as { thread: string } | null;
    const r = ref.trim().toLowerCase();
    if (POST_NAME.test(r) && scope !== null) {
      const here = threadOf("", r, scope);
      if (this.db.query("SELECT 1 FROM threads WHERE thread = ?").get(here)) return { thread: here };
    }
    if (/^n?[0-9a-f]{6,16}$/.test(r)) {
      const threads = this.db.query("SELECT thread FROM threads WHERE thread LIKE ? LIMIT 2").all(`${r}%`) as { thread: string }[];
      if (threads.length === 1) return { thread: threads[0]!.thread };
      if (threads.length > 1) throw new PostError(`More than one post starts with ${r}. Give more of its id.`);
      const versions = this.db.query("SELECT id, thread FROM posts WHERE id LIKE ? LIMIT 2").all(`${r}%`) as { id: string; thread: string }[];
      if (versions.length === 1) return { thread: versions[0]!.thread, version: versions[0]!.id };
      if (versions.length > 1) throw new PostError(`More than one post starts with ${r}. Give more of its id.`);
    }
    if (POST_NAME.test(r)) {
      const named = this.db.query("SELECT thread, scope FROM threads WHERE name = ? LIMIT 6").all(r) as { thread: string; scope: string | null }[];
      if (named.length === 1) return { thread: named[0]!.thread };
      if (named.length > 1)
        throw new PostError(`Posts in ${named.length > 5 ? "several places" : named.map((n) => n.scope ?? "this Mac").join(", ")} are named ${r}. Run this in the right repository, or give the id \`oh-board posts ${r}\` shows.`);
    }
    return null;
  }

  stats(): { posts: number; threads: number; notes: number; withFiles: number; fileBytes: number; uses: number } {
    if (!this.available) return { posts: 0, threads: 0, notes: 0, withFiles: 0, fileBytes: 0, uses: 0 };
    const one = (sql: string) => (this.db.query(sql).get() as { n: number | null }).n ?? 0;
    return {
      posts: one("SELECT count(*) AS n FROM posts"),
      threads: one("SELECT count(*) AS n FROM threads"),
      notes: one("SELECT count(*) AS n FROM threads WHERE kind = 'note'"),
      withFiles: one("SELECT count(*) AS n FROM posts WHERE files_here = 1"),
      fileBytes: one("SELECT sum(bytes) AS n FROM posts WHERE files_here = 1"),
      uses: one("SELECT count(*) AS n FROM uses"),
    };
  }
}
