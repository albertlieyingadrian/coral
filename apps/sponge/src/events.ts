/**
 * What changed in the store, told as it happens.
 *
 * - The page keeps a stream open (`/api/events`) and reads again when links or posts changed,
 *   instead of asking every 30 seconds.
 * - OH reads `oh-sponge serve --json`: a line when the posts waiting for the person change, and
 *   a line when an agent asks for a post to be shown.
 *
 * `check()` runs after anything that may have changed the store: each indexing round, which also
 * notices other programs' writes, and each change made through the page. When nothing changed it
 * costs two small queries.
 */
import type { PostKind } from "./posts.ts";
import type { LinksStore } from "./store.ts";

export interface Change {
  links: boolean;
  posts: boolean;
}

/** Posts the person has not seen yet. */
export interface Attention {
  /**
   * How many: posts and links agents sent the person in the last 14 days, not archived, not
   * opened since their latest version, and newer than the person's last look at For you.
   */
  new: number;
  /** The newest one. */
  thread: string | null;
  title: string | null;
  ohSession: string | null;
  /** How many came from each OH session. */
  bySession: Record<string, number>;
}

/** An agent asked for a post to be shown as it posted it (`oh-sponge post --open`). */
export interface OpenRequest {
  thread: string;
  post: string;
  kind: PostKind;
  title: string;
  /** The address, for a link. */
  url: string | null;
  ohSession: string | null;
  session: string | null;
  at: string;
}

const NEW_DAYS = 14;
/** A request to show a post counts only this soon after it was posted, so a late one never pops up. */
const OPEN_WITHIN_MS = 120_000;

interface Counters {
  /** Rows this connection changed. */
  own: number;
  /** Changes when another connection commits. */
  others: number;
}

interface Signature {
  sightings: number;
  posts: number;
  marks: number;
  pruned: string;
  seen: string;
}

type Listener<T> = (value: T) => void;

export class StoreEvents {
  private counters: Counters;
  private signature: Signature;
  private current: Attention;
  /** Posts after this row were not looked at for requests to show them. */
  private openedThrough: number;
  private readonly changeListeners = new Set<Listener<Change>>();
  private readonly attentionListeners = new Set<Listener<Attention>>();
  private readonly openListeners = new Set<Listener<OpenRequest>>();

  constructor(private readonly store: LinksStore) {
    this.counters = this.readCounters();
    this.signature = this.readSignature();
    this.openedThrough = this.signature.posts;
    this.current = this.readAttention();
  }

  /** Posts waiting for the person now. */
  attention(): Attention {
    return this.current;
  }

  onChange(listener: Listener<Change>): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onAttention(listener: Listener<Attention>): () => void {
    this.attentionListeners.add(listener);
    return () => this.attentionListeners.delete(listener);
  }

  onOpen(listener: Listener<OpenRequest>): () => void {
    this.openListeners.add(listener);
    return () => this.openListeners.delete(listener);
  }

  /** Look for changes since the last look, and tell the listeners. */
  check(): void {
    const counters = this.readCounters();
    if (counters.own === this.counters.own && counters.others === this.counters.others) return;
    const others = counters.others !== this.counters.others;
    this.counters = counters;
    const before = this.signature;
    const now = (this.signature = this.readSignature());
    let links = now.sightings !== before.sightings || now.marks !== before.marks || now.pruned !== before.pruned;
    let posts = now.posts !== before.posts || now.marks !== before.marks || now.pruned !== before.pruned || now.seen !== before.seen;
    // Another program changed what none of these show, such as removing rows: read both again.
    // This program's own changes of that kind (reading positions, session names) show next time.
    if (others && !links && !posts) links = posts = true;
    if (posts) {
      this.requests(now.posts);
      const attention = this.readAttention();
      const changed = JSON.stringify(attention) !== JSON.stringify(this.current);
      this.current = attention;
      if (changed) for (const listener of this.attentionListeners) safely(listener, attention);
    }
    if (links || posts) for (const listener of this.changeListeners) safely(listener, { links, posts });
  }

  private requests(lastRow: number): void {
    // The newest posts were removed, so their row numbers may be used again.
    if (lastRow < this.openedThrough) this.openedThrough = lastRow;
    if (lastRow === this.openedThrough) return;
    const rows = this.store.db
      .query("SELECT rowid AS row, id, thread, kind, title, url, oh_session, session, at FROM posts WHERE rowid > ? AND open = 1 ORDER BY rowid")
      .all(this.openedThrough) as { row: number; id: string; thread: string; kind: PostKind; title: string; url: string | null; oh_session: string | null; session: string | null; at: string }[];
    this.openedThrough = lastRow;
    const now = this.store.now().getTime();
    for (const r of rows) {
      if (now - Date.parse(r.at) > OPEN_WITHIN_MS) continue;
      const request: OpenRequest = { thread: r.thread, post: r.id, kind: r.kind, title: r.title, url: r.kind === "link" ? r.url : null, ohSession: r.oh_session, session: r.session, at: r.at };
      for (const listener of this.openListeners) safely(listener, request);
    }
  }

  private readCounters(): Counters {
    const own = (this.store.db.query("SELECT total_changes() AS n").get() as { n: number }).n;
    const others = (this.store.db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
    return { own, others };
  }

  private readSignature(): Signature {
    const row = this.store.db
      .query(
        `SELECT (SELECT max(rowid) FROM sightings) AS sightings, (SELECT max(rowid) FROM posts) AS posts, (SELECT max(rowid) FROM marks) AS marks,
                (SELECT value FROM meta WHERE name = 'pruned_at') AS pruned, (SELECT value FROM meta WHERE name = 'foryou_seen') AS seen`,
      )
      .get() as { sightings: number | null; posts: number | null; marks: number | null; pruned: string | null; seen: string | null };
    return { sightings: row.sightings ?? 0, posts: row.posts ?? 0, marks: row.marks ?? 0, pruned: row.pruned ?? "", seen: row.seen ?? "" };
  }

  private readAttention(): Attention {
    const since = new Date(this.store.now().getTime() - NEW_DAYS * 864e5).toISOString();
    const seen = this.store.forYouSeen();
    const rows = this.store.db
      .query(
        `SELECT t.thread, coalesce(nullif(t.title, ''), p.title) AS title, p.oh_session AS ohSession
           FROM threads t JOIN posts p ON p.id = t.latest
          WHERE t.kind != 'note' AND t.archived = 0 AND t.last_at > ?
            AND (t.opened_at IS NULL OR t.opened_at < t.last_at) AND p.by_kind != 'human'
          ORDER BY t.last_at DESC, t.thread DESC`,
      )
      .all(seen && seen > since ? seen : since) as { thread: string; title: string; ohSession: string | null }[];
    const bySession: Record<string, number> = {};
    for (const r of rows) if (r.ohSession) bySession[r.ohSession] = (bySession[r.ohSession] ?? 0) + 1;
    const first = rows[0];
    return { new: rows.length, thread: first?.thread ?? null, title: first?.title ?? null, ohSession: first?.ohSession ?? null, bySession };
  }
}

function safely<T>(listener: Listener<T>, value: T): void {
  try {
    listener(value);
  } catch {
    // one listener's failure is its own
  }
}
