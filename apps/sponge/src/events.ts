/**
 * What changed in the store, told as it happens.
 *
 * - The page keeps a stream open (`/api/events`) and reads again when links or posts changed,
 *   instead of asking every 30 seconds.
 * - OH reads `oh-sponge serve --json`: a line when the posts waiting for the person change, and
 *   a line when a session asks for a post to be shown or its tab closed.
 *
 * `check()` runs after anything that may have changed the store: each indexing round, which also
 * notices other programs' writes, and each change made through the page. When nothing changed it
 * costs two small queries.
 */
import { unseenPosts } from "./foryou.ts";
import type { PostKind, PostView } from "./posts.ts";
import { isPanelAction, type PanelAction } from "./records.ts";
import type { LinksStore } from "./store.ts";

export interface Change {
  links: boolean;
  posts: boolean;
}

/** Posts the person has not seen yet. */
export interface Attention {
  /**
   * How many: posts agents made for the person in the last 14 days, not archived, not opened
   * since their latest version, and newer than the person's last look at For you (foryou.ts).
   */
  new: number;
  /** The newest one. */
  thread: string | null;
  title: string | null;
  ohSession: string | null;
  /** How many came from each OH session. */
  bySession: Record<string, number>;
}

interface TabTarget {
  thread: string;
  /** The version to show: the newest. */
  post: string;
  kind: PostKind;
  title: string;
  /**
   * What the tab loads: the address of a link or a page, or where the file viewer serves a post's
   * files. Null when the files are no longer on this Mac.
   */
  url: string | null;
}

/** OH routes panel commands to the issuing session; older open and close requests can lack that identity. */
export type TabRequest = {
  session: string | null;
  at: string;
} & (
  | ({ what: "open" | "close"; ohSession: string | null } & TabTarget)
  | ({ what: "panel"; action: PanelAction; ohSession: string } & Partial<TabTarget>)
);

/** A request counts only this soon after it was made, so a late one never pops up. */
const REQUEST_WITHIN_MS = 120_000;

type UseRow = { what: string; post: string | null; oh_session: string | null; session: string | null; at: string };
const REQUEST_ROWS = "SELECT what, post, oh_session, session, at FROM uses WHERE (what IN ('open', 'close') OR what GLOB 'panel-*')";

export interface EventsOptions {
  /** Where the file viewer serves a post's files (viewer.ts). */
  filesAddress?(post: PostView): string | null;
}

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
  uses: number;
  pruned: string;
  seen: string;
  /** What links and the search index were last derived with, which changes when upkeep ends. */
  derived: string;
}

type Listener<T> = (value: T) => void;

export class StoreEvents {
  private counters: Counters;
  private signature: Signature;
  private current: Attention;
  /** Uses after this row were not looked at for requests. */
  private requestedThrough: number;
  /** The last use before this reader started. */
  private readonly startedThrough: number;
  private readonly changeListeners = new Set<Listener<Change>>();
  private readonly attentionListeners = new Set<Listener<Attention>>();
  private readonly tabListeners = new Set<Listener<TabRequest>>();

  constructor(
    private readonly store: LinksStore,
    private readonly options: EventsOptions = {},
  ) {
    this.counters = this.readCounters();
    this.signature = this.readSignature();
    this.requestedThrough = this.startedThrough = this.signature.uses;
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

  /** Requests to show a post or close its tab. */
  onTab(listener: Listener<TabRequest>): () => void {
    this.tabListeners.add(listener);
    return () => this.tabListeners.delete(listener);
  }

  /** Look for changes since the last look, and tell the listeners. */
  check(): void {
    const counters = this.readCounters();
    if (counters.own === this.counters.own && counters.others === this.counters.others) return;
    const others = counters.others !== this.counters.others;
    this.counters = counters;
    const before = this.signature;
    const now = (this.signature = this.readSignature());
    const derived = now.derived !== before.derived;
    let links = now.sightings !== before.sightings || now.marks !== before.marks || now.pruned !== before.pruned || derived;
    let posts = now.posts !== before.posts || now.marks !== before.marks || now.pruned !== before.pruned || now.seen !== before.seen || derived;
    // A session read posts or asked for a tab: no list changes.
    const used = now.uses !== before.uses;
    if (used) this.requests(now.uses);
    // Another program changed what none of these show, such as removing rows: read both again.
    // This program's own changes of that kind (reading positions, session names) show next time.
    if (others && !links && !posts && !used) links = posts = true;
    if (posts) {
      const attention = this.readAttention();
      const changed = JSON.stringify(attention) !== JSON.stringify(this.current);
      this.current = attention;
      if (changed) for (const listener of this.attentionListeners) safely(listener, attention);
    }
    if (links || posts) for (const listener of this.changeListeners) safely(listener, { links, posts });
  }

  /**
   * Requests made in the last two minutes, before this reader started, oldest first. A program that
   * starts now acts on them, so the post whose `--open` got OH to start Sponge still shows, and an ask
   * made while Sponge was starting again is not lost. Later requests come through `onTab`.
   */
  recentRequests(): TabRequest[] {
    const since = new Date(this.store.now().getTime() - REQUEST_WITHIN_MS).toISOString();
    const rows = this.store.db
      .query(`${REQUEST_ROWS} AND at >= ? AND rowid <= ? ORDER BY rowid`)
      .all(since, this.startedThrough) as UseRow[];
    return this.toRequests(rows);
  }

  private requests(lastRow: number): void {
    // The newest uses were removed, so their row numbers may be used again.
    if (lastRow < this.requestedThrough) this.requestedThrough = lastRow;
    if (lastRow === this.requestedThrough) return;
    const rows = this.store.db
      .query(`${REQUEST_ROWS} AND rowid > ? ORDER BY rowid`)
      .all(this.requestedThrough) as UseRow[];
    this.requestedThrough = lastRow;
    for (const request of this.toRequests(rows)) for (const listener of this.tabListeners) safely(listener, request);
  }

  /** The requests still fresh, each naming its post's newest version. */
  private toRequests(rows: UseRow[]): TabRequest[] {
    const now = this.store.now().getTime();
    const out: TabRequest[] = [];
    for (const r of rows) {
      if (now - Date.parse(r.at) > REQUEST_WITHIN_MS) continue;
      const caller = { session: r.session, at: r.at };
      const action = r.what.startsWith("panel-") ? r.what.slice("panel-".length) : null;
      if (r.oh_session && !r.post && (action === "show" || action === "hide" || action === "focus")) {
        out.push({ what: "panel", action, ohSession: r.oh_session, ...caller });
        continue;
      }
      const view = r.post ? this.store.posts.view(r.post) : null;
      if (!view || view.kind === "note") continue;
      const url = view.kind === "file" ? (this.options.filesAddress?.(view) ?? null) : view.url;
      const target = { thread: view.thread, post: view.id, kind: view.kind, title: view.title, url };
      if (r.what === "open" || r.what === "close") out.push({ what: r.what, ohSession: r.oh_session, ...caller, ...target });
      else if (r.oh_session && isPanelAction(action)) out.push({ what: "panel", action, ohSession: r.oh_session, ...caller, ...target });
    }
    return out;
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
                (SELECT max(rowid) FROM uses) AS uses, (SELECT value FROM meta WHERE name = 'pruned_at') AS pruned,
                (SELECT value FROM meta WHERE name = 'foryou_seen') AS seen,
                coalesce((SELECT value FROM meta WHERE name = 'rules'), '') || ' ' || coalesce((SELECT value FROM meta WHERE name = 'search_index'), '') AS derived`,
      )
      .get() as { sightings: number | null; posts: number | null; marks: number | null; uses: number | null; pruned: string | null; seen: string | null; derived: string };
    return { sightings: row.sightings ?? 0, posts: row.posts ?? 0, marks: row.marks ?? 0, uses: row.uses ?? 0, pruned: row.pruned ?? "", seen: row.seen ?? "", derived: row.derived };
  }

  private readAttention(): Attention {
    const rows = unseenPosts(this.store, this.store.now());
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
