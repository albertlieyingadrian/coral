/**
 * The Board store: one SQLite file shared by every session on this device.
 *
 * - `sightings` is append-only. Rows are never edited; a sighting id is derived from its source,
 *   so indexing the same transcript twice, or merging another device's copy, adds nothing new.
 * - `marks` holds what people change (archive, read, rename) as last-writer-wins stamps.
 * - `links`, `link_state` and the search index are derived. Each can be rebuilt from the tables
 *   above, and the same function computes them on every path.
 * - Retention (retention.ts) drops sightings by a tier each one carries from the moment it is
 *   written. Writes skip what is already past its time, and `prune` removes what has aged out
 *   since, so a store that was rebuilt, read in pieces or merged from devices holds the same rows.
 * - `searches` and `feedback` record what agents and people looked for and whether it helped
 *   (feedback.ts). Rows are written once; unjudged searches leave with the research window.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { nudgeBoard } from "./board-wake.ts";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { Clock } from "@hraness/coral/hlc";
import { openStore, openStoreToRead, write, type Migration } from "@hraness/coral/sqlite";
import type { Collector } from "./extract/collect.ts";
import { PostStore, isPostKey } from "./post-store.ts";
import { LINK_SHARE_SCHEMA, postLinkKey } from "./posts.ts";
import { DEFAULT_RETENTION, TIERS, cutoff, expired, expiresAt, tier, type Retention, type Tier } from "./retention.ts";
import { scrubText } from "./scrub.ts";
import type { Principal, Relation, SessionInfo, Sighting } from "./types.ts";
import { canonicalize, classify, noiseReason, type Owner } from "./url.ts";

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      db.exec(`
        CREATE TABLE device (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE sightings (
          rowid INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          key TEXT NOT NULL,
          url TEXT NOT NULL,
          at TEXT NOT NULL,
          relation TEXT NOT NULL,
          by_kind TEXT NOT NULL,
          by_json TEXT NOT NULL,
          source TEXT NOT NULL,
          session TEXT,
          project TEXT,
          device TEXT NOT NULL,
          label TEXT,
          context TEXT,
          note TEXT,
          secret INTEGER NOT NULL,
          action INTEGER NOT NULL
        );
        CREATE INDEX sightings_key ON sightings(key, at);
        CREATE INDEX sightings_session ON sightings(session);
        CREATE INDEX sightings_at ON sightings(at);
        CREATE VIRTUAL TABLE sightings_fts USING fts5(
          title, address, context,
          tokenize = 'unicode61 remove_diacritics 2', content = '', contentless_delete = 1
        );
        CREATE TABLE links (
          key TEXT PRIMARY KEY,
          url TEXT NOT NULL,
          host TEXT NOT NULL,
          kind TEXT NOT NULL,
          own INTEGER NOT NULL,
          repo TEXT,
          title TEXT NOT NULL,
          first_at TEXT NOT NULL,
          last_at TEXT NOT NULL,
          sightings INTEGER NOT NULL,
          sessions INTEGER NOT NULL,
          human INTEGER NOT NULL,
          agent INTEGER NOT NULL,
          automation INTEGER NOT NULL,
          human_sent INTEGER NOT NULL,
          agent_sent INTEGER NOT NULL,
          visited INTEGER NOT NULL,
          mentioned INTEGER NOT NULL,
          saved INTEGER NOT NULL,
          subagent_only INTEGER NOT NULL,
          noise TEXT,
          secret INTEGER NOT NULL,
          action INTEGER NOT NULL,
          authors TEXT NOT NULL
        );
        CREATE INDEX links_last ON links(last_at);
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL,
          title TEXT,
          title_final INTEGER NOT NULL DEFAULT 0,
          project TEXT,
          device TEXT NOT NULL,
          first_at TEXT,
          last_at TEXT
        );
        CREATE TABLE marks (
          id TEXT PRIMARY KEY,
          key TEXT NOT NULL,
          field TEXT NOT NULL,
          value TEXT NOT NULL,
          stamp TEXT NOT NULL,
          device TEXT NOT NULL
        );
        CREATE INDEX marks_key ON marks(key, field, stamp);
        CREATE TABLE link_state (key TEXT PRIMARY KEY, archived INTEGER NOT NULL, read_at TEXT, title TEXT);
        CREATE TABLE files (path TEXT PRIMARY KEY, ino INTEGER NOT NULL, offset INTEGER NOT NULL, state TEXT, indexed_at TEXT NOT NULL);
      `);
    },
  },
  {
    version: 2,
    up(db) {
      // Adds no rows and removes none: a tier column, a small table, and the search index rebuilt
      // from the sightings it indexes. No transcript needs reading again.
      db.exec(`
        -- Rows leave the search index through FTS5's 'delete' command (see SEARCH_INDEX), so word
        -- statistics stay exact. A contentless_delete table drops rows but keeps counting their
        -- words, and pruning would slowly skew every score. The store fills the index on open.
        DROP TABLE sightings_fts;
        CREATE VIRTUAL TABLE sightings_fts USING fts5(title, address, context, tokenize = 'unicode61 remove_diacritics 2', content = '');
        -- Each sighting's retention tier. Null until the store, which knows whose work is whose,
        -- assigns it; it is assigned again when the owner list changes.
        ALTER TABLE sightings ADD COLUMN tier TEXT;
        CREATE INDEX sightings_tier ON sightings(tier, at);
        CREATE TABLE meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);
    },
  },
  {
    version: 3,
    up(db) {
      // What was searched and what came back, and what agents and people said about it
      // (feedback.ts). Adds two empty tables and changes nothing else.
      db.exec(`
        CREATE TABLE searches (
          id TEXT PRIMARY KEY,
          at TEXT NOT NULL,
          by_kind TEXT NOT NULL,
          app TEXT,
          session TEXT,
          command TEXT NOT NULL,
          query TEXT NOT NULL,
          filters TEXT NOT NULL,
          results TEXT NOT NULL
        );
        CREATE INDEX searches_at ON searches(at);
        CREATE TABLE feedback (
          id TEXT PRIMARY KEY,
          at TEXT NOT NULL,
          search TEXT,
          verdict TEXT NOT NULL,
          keys TEXT NOT NULL,
          noise TEXT NOT NULL,
          found TEXT,
          found_key TEXT,
          found_seen TEXT,
          found_rank INTEGER,
          note TEXT,
          by_kind TEXT NOT NULL,
          app TEXT,
          session TEXT
        );
        CREATE INDEX feedback_search ON feedback(search);
        CREATE INDEX feedback_at ON feedback(at);
      `);
    },
  },
  {
    version: 4,
    up(db) {
      // Posts and notes (posts.ts), and what sessions read of them. Adds empty tables and changes
      // nothing else. A post is written once; `threads` is derived from posts and their marks.
      db.exec(`
        CREATE TABLE posts (
          id TEXT PRIMARY KEY,
          thread TEXT NOT NULL,
          kind TEXT NOT NULL,
          at TEXT NOT NULL,
          title TEXT NOT NULL,
          why TEXT,
          url TEXT,
          body TEXT,
          name TEXT,
          scope TEXT,
          place TEXT,
          folder TEXT,
          files TEXT,
          entry TEXT,
          bytes INTEGER NOT NULL DEFAULT 0,
          open INTEGER NOT NULL DEFAULT 0,
          by_kind TEXT NOT NULL,
          by_json TEXT NOT NULL,
          session TEXT,
          oh_session TEXT,
          device TEXT NOT NULL,
          source TEXT NOT NULL,
          files_here INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX posts_thread ON posts(thread, at, id);
        CREATE INDEX posts_at ON posts(at);
        CREATE INDEX posts_scope ON posts(scope, at);
        CREATE INDEX posts_session ON posts(session, at);
        CREATE TABLE threads (
          thread TEXT PRIMARY KEY,
          latest TEXT NOT NULL,
          kind TEXT NOT NULL,
          scope TEXT,
          name TEXT,
          versions INTEGER NOT NULL,
          first_at TEXT NOT NULL,
          last_at TEXT NOT NULL,
          archived INTEGER NOT NULL DEFAULT 0,
          archived_at TEXT,
          pinned INTEGER NOT NULL DEFAULT 0,
          title TEXT,
          opened_at TEXT,
          first_opened_at TEXT
        );
        CREATE INDEX threads_last ON threads(last_at);
        CREATE INDEX threads_scope ON threads(scope, last_at);
        CREATE TABLE uses (
          id TEXT PRIMARY KEY,
          at TEXT NOT NULL,
          what TEXT NOT NULL,
          by_kind TEXT NOT NULL,
          app TEXT,
          session TEXT,
          scope TEXT,
          post TEXT,
          shown INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX uses_at ON uses(at);
        -- Links people sent or saved, by when and where: a brief's links (SENT_HERE_SQL in
        -- post-commands.ts) and For you's (FROM_YOU_SQL in foryou.ts). Both queries must state this
        -- condition word for word, or SQLite won't use the index. It holds every column they read,
        -- so neither reads the table itself, which on a cold start would mean thousands of reads
        -- across the whole file.
        CREATE INDEX sightings_people ON sightings(at, key, project, by_kind, relation) WHERE by_kind = 'human' AND relation IN ('sent', 'saved');
        -- Links agents sent the person, by when and in which session, leaving out subagents, whose
        -- messages go to another agent: For you's Keeps coming up (COMING_UP_SQL in foryou.ts). Like
        -- sightings_people, the query states this condition word for word and reads only the index.
        CREATE INDEX sightings_agent_sends ON sightings(at, key, session, by_kind, relation, coalesce(json_extract(by_json, '$.subagent'), 0))
          WHERE by_kind = 'agent' AND relation = 'sent' AND session IS NOT NULL AND coalesce(json_extract(by_json, '$.subagent'), 0) = 0;
        -- Links the person opened from Board's page (OPENED in foryou.ts), without reading what
        -- agents said about their searches.
        CREATE INDEX feedback_opened ON feedback(by_kind, keys) WHERE verdict = 'opened';
      `);
    },
  },
  {
    version: 5,
    up(db) {
      // Sessions ask OH to show a post or close its tab (`open`, `close`, `post --open`), and OH
      // shows it only for the session the person is looking at, so a use says which OH session asked.
      db.exec("ALTER TABLE uses ADD COLUMN oh_session TEXT");
    },
  },
  {
    version: LINK_SHARE_SCHEMA,
    up(db) {
      db.exec(`
        ALTER TABLE posts ADD COLUMN link_key TEXT;
        ALTER TABLE marks ADD COLUMN post_link_key TEXT;
        CREATE INDEX marks_post_link ON marks(post_link_key,stamp) WHERE post_link_key IS NOT NULL;
      `);
      const add = db.query("UPDATE posts SET link_key=? WHERE id=?");
      for (const { id, url } of db.query("SELECT id,url FROM posts WHERE kind='link'").iterate() as Iterable<{ id: string; url: string }>) {
        add.run(postLinkKey("link", url), id);
      }
      db.exec(`
        CREATE INDEX post_link_shares ON posts(link_key,at DESC,id DESC) WHERE link_key IS NOT NULL;
        -- Rebuild the post projection with address-scoped marks without reindexing the reading list.
        INSERT OR IGNORE INTO meta(name,value)
          SELECT 'derive', json_object('rules',value,'phase','threads','after','') FROM meta WHERE name='rules';
        UPDATE meta SET value=json_set(value,'$.after','')
          WHERE name='derive' AND json_valid(value) AND json_extract(value,'$.phase')='threads';
      `);
    },
  },
];

/**
 * What the search index was built with. A row leaves a contentless FTS5 index only when the
 * 'delete' command is given the very words it went in with, or the index quietly goes wrong. So
 * when those words could have changed (searchText, addressWords, or SQLite's tokenizer) the store
 * rebuilds the index from the sightings before deleting anything: bump this number with any
 * change to those functions.
 */
const SEARCH_INDEX = 1;

/**
 * The search index. Words are not stemmed: on the owner's history, porter stemming put fewer
 * held-out links in the top ten (0.158 against 0.179; docs/evidence/stemming-eval.json).
 * Rebuilding drops and creates the table, so a new tokenizer takes effect with a SEARCH_INDEX bump.
 */
const SEARCH_TABLE =
  "CREATE VIRTUAL TABLE sightings_fts USING fts5(title, address, context, tokenize = 'unicode61 remove_diacritics 2', content = '')";

/**
 * What links, their state and each sighting's tier were derived with. Bump it with any change to
 * how addresses are classified, labelled or tiered (url.ts, retention.ts, recompute): the store
 * then derives them again from the sightings, the way a fresh store would. The owner's settings
 * are part of it, so naming another GitHub account re-derives too.
 */
const RULES = 2;

function rulesVersion(owner: Owner): string {
  return `${RULES} ${JSON.stringify(owner)}`;
}

/** What a sighting is searched by. Adding a row to the index and taking it out must use the same values. */
function searchText(s: { label?: string | null; note?: string | null; url: string; context?: string | null }): [string, string, string] {
  return [[s.label, s.note].filter(Boolean).join(" "), addressWords(s.url), s.context ?? ""];
}

function searchIndexVersion(db: Database): string {
  return `${SEARCH_INDEX} sqlite ${(db.query("SELECT sqlite_version() AS v").get() as { v: string }).v}`;
}

export const MARK_FIELDS = ["archived", "read", "title"] as const;
export type MarkField = (typeof MARK_FIELDS)[number];

export interface Mark {
  id: string;
  key: string;
  field: MarkField;
  /** JSON. */
  value: string;
  stamp: string;
  device: string;
}

export interface LinkRow {
  key: string;
  url: string;
  host: string;
  kind: string;
  own: number;
  repo: string | null;
  title: string;
  first_at: string;
  last_at: string;
  sightings: number;
  sessions: number;
  human: number;
  agent: number;
  automation: number;
  human_sent: number;
  agent_sent: number;
  visited: number;
  mentioned: number;
  saved: number;
  subagent_only: number;
  noise: string | null;
  secret: number;
  action: number;
  /** JSON list of who saw it, most frequent first. */
  authors: string;
  archived?: number;
  read_at?: string | null;
  custom_title?: string | null;
}

export interface Author {
  kind: Principal["kind"];
  /** Display name: "You", "Claude Opus", "Codex gpt-6.2", "task notification". */
  name: string;
  count: number;
}

/** Words of an address, for search: `github.com/oven-sh/bun/issues/3` → `github com oven sh bun issues 3`. */
export function addressWords(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname.replace(/^www\./, "")} ${decodeURIComponent(u.pathname)} ${decodeURIComponent(u.search)}`.split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
  } catch {
    return url;
  }
}

/**
 * Who did something, as people read it. Only a person's own records read as "You": an
 * automation or an agent always says what it is first, whatever its record calls it, since a
 * sandboxed session can hand in a record that claims any app or route.
 */
export function authorName(by: Principal): string {
  if (by.kind === "human") return by.via === "relay" ? "You (via agent)" : "You";
  const word = (s: string | undefined) => (s ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "").slice(0, 40);
  if (by.kind === "automation") {
    const via = word(by.via);
    return via ? `automation (${via.replace(/-/g, " ")})` : "automation";
  }
  const model = (by.model ?? "").replace(/[^A-Za-z0-9._:-]+/g, "").slice(0, 60);
  const family = /claude-(opus|sonnet|haiku|fable)/.exec(model)?.[1];
  const app = word(by.app);
  const name = family
    ? `Claude ${family[0]!.toUpperCase()}${family.slice(1)}`
    : app === "codex" ? `Codex${model ? " " + model : ""}` : app === "claude-code" ? "Claude" : app ? `agent (${app})` : "agent";
  return by.subagent ? `${name} (subagent)` : by.via === "peer" ? `${name} (peer)` : name;
}

export interface StoreOptions {
  retention?: Partial<Retention>;
  /** The time retention measures from. Tests pin it; everything else uses the real clock. */
  now?: () => Date;
  /**
   * Open the store to read, changing nothing on disk: for a session that may not write it, such
   * as an agent in a sandbox. Nothing is created, upgraded or rebuilt, and every method that
   * writes fails.
   */
  readOnly?: boolean;
  /** Where posts' files are kept. By default a folder beside the store named after it: `sponge-posts`. */
  filesDir?: string;
  /** For tests: how long opening the store spends on upkeep it finds waiting (100 ms). */
  upkeepAtOpenMs?: number;
  /**
   * For tests: how long a step of a prune or of upkeep takes rows before it commits (20 ms).
   * Infinity makes each step take as many as it would on the fastest machine.
   */
  stepMs?: number;
}

const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
/** The oldest schema whose tables every read here can rely on. */
const OLDEST_READABLE = 3;

/** A store opened to read is at a schema older than this build can read. */
export class StoreOutdatedError extends Error {
  constructor(readonly found: number) {
    super(`Board's store is from an older version (schema ${found}). It is upgraded the next time Board runs where it may write.`);
  }
}

export interface PruneResult {
  sightings: number;
  /** Links that no longer have any sighting, so they left every view. */
  links: number;
  /** Searches nobody said anything about, once older than the research window (feedback.ts). */
  searches: number;
  /** Posts that left: archived ones past their time and old notes (post-store.ts). */
  posts: number;
  /** Posts whose files left, and how many bytes that freed. */
  postFiles: number;
  postBytes: number;
  /** Records of sessions reading posts, once older than the research window. */
  uses: number;
  /**
   * Set when nothing was pruned because upkeep for other settings is under way (`LinksStore.upkeep`):
   * the programs with those settings finish it, and a later prune goes ahead.
   */
  waitedFor?: "upkeep";
}

/** A full prune runs at most this often from indexing; writes never add what is already expired. */
const PRUNE_EVERY_MS = 36e5;
/**
 * A step of a prune or of upkeep takes rows until this long has gone, then works out what they
 * touched and commits: about 25 ms in all. On 160,000 made-up sightings, removing one took about
 * 75 µs (most of it taking its words out of the search index, and the commit), giving one a tier
 * 13 µs, deriving a link again 52 µs and putting a row in the search index 14 µs.
 */
const STEP_MS = 20;
/**
 * The most sightings of one address a step of a prune removes. A store left for weeks can have a
 * hundred thousand to remove, which in one transaction held the store for ten seconds and more,
 * long enough for an agent's post to give up; and one address can have thousands.
 */
const PRUNE_STEP = 250;
/**
 * How many of the oldest expired sightings a step of a prune reads to choose the addresses it
 * takes: enough that STEP_MS, not this, ends a step.
 */
const PRUNE_SEEDS = 256;
/** The pages of the search index one step of a prune's merge writes (FTS5 'merge'): about 2 MB. */
const MERGE_STEP = 500;
/**
 * How a prune, or upkeep, paces its steps. Once it has worked this long since it last rested (about
 * eight steps, or fewer when one copies the log into the store), it rests PRUNE_REST_MS, the longest
 * SQLite's busy handler sleeps between tries, so a program waiting to write gets its turn within
 * about a third of a second. While the log is copied the store isn't held either. Resting as long as
 * it had worked, a prune of 150,000 made-up sightings took twice as long, and posts sent during it
 * got in no sooner (35 ms).
 */
const PRUNE_HOLD_MS = 250;
const PRUNE_REST_MS = 100;

function pruneRest(heldMs: number): number {
  return heldMs < PRUNE_HOLD_MS ? 0 : PRUNE_REST_MS;
}
/**
 * The pages of log (4 KB each) a whole prune or whole upkeep lets build up before SQLite copies
 * them into the store, which it otherwise does after any commit that leaves 1000
 * (wal_autocheckpoint). A step writes a few thousand, and Apple's SQLite, which Bun uses on macOS,
 * ends every copy with a flush of the drive's whole cache (checkpoint_fullfsync): 50 to 700 ms each
 * on a busy Mac. Copying after every step, a prune of 150,000 made-up sightings spent 52 of its 60 s
 * there; copying at 16,000 pages, about every fifth step, it took 15 s and the log grew to 78 MB.
 */
const LONG_WORK_LOG_PAGES = 16_000;
/** The most one step of upkeep (`LinksStore.upkeep`) takes of each kind; STEP_MS mostly ends it first. */
const UPKEEP_STEP = { tiers: 2000, links: 500, state: 500, threads: 500, search: 2000 } as const;

/**
 * Take `items` in order until they run out or `ms` has gone (a step's time, STEP_MS). Returns how
 * many were taken, and whether that was the last of them: every one taken, and fewer came than a
 * step asks for.
 */
function takeFor<T>(items: T[], limit: number, ms: number, take: (item: T) => void): { taken: number; done: boolean } {
  const started = performance.now();
  let taken = 0;
  for (const item of items) {
    take(item);
    taken++;
    if (performance.now() - started >= ms) break;
  }
  return { taken, done: taken === items.length && items.length < limit };
}
/**
 * How long a program that opens the store spends on upkeep it finds waiting (one step more at most).
 * A small store's upkeep ends within it; a big store's goes on in the helper beside its rounds, and
 * in each program that opens the store meanwhile, so none of them waits long for it.
 */
const UPKEEP_AT_OPEN_MS = 100;

/**
 * Deriving again under way, after the rules or the owner's settings changed: for which, at which
 * phase, and the last sighting, address or thread done in it.
 */
interface DeriveProgress {
  rules: string;
  phase: "tiers" | "links" | "state" | "threads";
  after: number | string;
}

/**
 * The search index being built again: for which version, up to which sighting (null until the old
 * index is dropped; later sightings went in as they were added) and the last sighting put in.
 */
interface ReindexProgress {
  version: string;
  until: number | null;
  after: number;
}
/**
 * How often pruning also merges the search index. FTS5 keeps a deleted row's words until a merge
 * reaches its oldest segment, so without this the index would grow with everything pruned.
 */
const COMPACT_EVERY_MS = 7 * 864e5;

export class LinksStore {
  readonly db: Database;
  readonly device: { id: string; name: string };
  readonly clock: Clock;
  readonly retention: Retention;
  private readonly stepMs: number;
  /** Whole prunes and upkeep under way on this connection (`longWork`), and the log size it copied at before them. */
  private readonly longWorks = { running: 0, pages: 1000 };
  readonly now: () => Date;
  /** Opened to read only (StoreOptions.readOnly). */
  readonly readOnly: boolean;
  /** The schema the store is at: the newest, unless it was opened to read before anyone upgraded it. */
  readonly schema: number;
  /** Posts and notes, and their files. */
  readonly posts: PostStore;
  /** What links, their state and tiers are derived with here (`rulesVersion`). */
  private readonly rules: string;
  /** What a search index built here is built with (`searchIndexVersion`). */
  private searchVersion = "";

  constructor(path: string, readonly owner: Owner, options: StoreOptions = {}) {
    this.retention = { ...DEFAULT_RETENTION, ...options.retention };
    this.stepMs = options.stepMs ?? STEP_MS;
    this.now = options.now ?? (() => new Date());
    this.readOnly = !!options.readOnly;
    this.rules = rulesVersion(owner);
    this.posts = new PostStore(this, options.filesDir ?? (path === ":memory:" ? null : join(dirname(path), `${basename(path).replace(/\.[^.]*$/, "")}-posts`)));
    if (options.readOnly) {
      const opened = openStoreToRead(path, { migrations: MIGRATIONS });
      if (opened.version < OLDEST_READABLE) {
        opened.db.close();
        throw new StoreOutdatedError(opened.version);
      }
      this.db = opened.db;
      this.schema = opened.version;
      try {
        this.device = (this.db.query("SELECT id, name FROM device LIMIT 1").get() as { id: string; name: string } | null) ?? { id: "", name: "" };
      } catch (error) {
        this.db.close();
        throw error;
      }
      this.clock = new Clock(this.device.id);
      return;
    }
    this.db = openStore(path, { migrations: MIGRATIONS });
    this.schema = LATEST;
    // A caller that is refused here opens the store to read instead, so the file must not stay open.
    try {
      let device = this.db.query("SELECT id, name FROM device LIMIT 1").get() as { id: string; name: string } | null;
      if (!device) {
        device = { id: randomBytes(8).toString("hex"), name: hostname().replace(/\.local$/, "") };
        this.db.query("INSERT INTO device (id, name, created_at) VALUES (?, ?, ?)").run(device.id, device.name, new Date().toISOString());
      }
      this.device = device;
      this.clock = new Clock(device.id);
      const latest = this.db.query("SELECT max(stamp) AS s FROM marks").get() as { s: string | null };
      if (latest.s) this.clock.observe(latest.s);
      this.searchVersion = searchIndexVersion(this.db);
      this.startUpkeep();
      this.drive(this.upkeepSteps(), { budgetMs: options.upkeepAtOpenMs ?? UPKEEP_AT_OPEN_MS, rest: false });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- writing sightings ----

  /** Add a sighting unless it is already stored or lies before the applicable cleanup cutoff. */
  insertSighting(s: Sighting, retentionAt?: Date): boolean {
    const t = tier(s, this.owner);
    if (retentionAt && expired(t, s.at, this.retention, retentionAt)) return false;
    const result = this.db
      .query(
        `INSERT OR IGNORE INTO sightings (id, key, url, at, relation, by_kind, by_json, source, session, project, device, label, context, note, secret, action, tier)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(s.id, s.key, s.url, s.at, s.relation, s.by.kind, JSON.stringify(s.by), s.source, s.session ?? null, s.project ?? null, s.device, s.label ?? null, s.context ?? null, s.note ?? null, s.secret ? 1 : 0, s.action ? 1 : 0, t);
    if (result.changes === 0) return false;
    this.db.query("INSERT INTO sightings_fts (rowid, title, address, context) VALUES (?, ?, ?, ?)").run(result.lastInsertRowid, ...searchText(s));
    return true;
  }

  private retentionReference(now: Date): Date | undefined {
    if (this.retention.automatic) return now;
    const lastPrune = Date.parse(this.metaValue("manual_pruned_at") ?? "");
    return Number.isFinite(lastPrune) ? new Date(lastPrune) : undefined;
  }

  private upsertSession(s: SessionInfo & { authoritativeTitle?: boolean }): void {
    this.db
      .query(
        `INSERT INTO sessions (id, source, title, title_final, project, device, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = CASE
             WHEN excluded.title_final = 1 AND NOT (sessions.title_final = 1 AND excluded.last_at IS NOT NULL AND sessions.last_at IS NOT NULL AND excluded.last_at < sessions.last_at) THEN excluded.title
             WHEN sessions.title_final = 0 AND sessions.title IS NULL THEN excluded.title
             ELSE sessions.title END,
           title_final = max(sessions.title_final, excluded.title_final),
           project = coalesce(sessions.project, excluded.project),
           first_at = CASE WHEN sessions.first_at IS NULL OR excluded.first_at < sessions.first_at THEN excluded.first_at ELSE sessions.first_at END,
           last_at = CASE WHEN sessions.last_at IS NULL OR excluded.last_at > sessions.last_at THEN excluded.last_at ELSE sessions.last_at END`,
      )
      .run(s.id, s.source, s.title ?? null, s.authoritativeTitle ? 1 : 0, s.project ?? null, s.device, s.firstAt ?? null, s.lastAt ?? null);
  }

  /** Add what an extractor collected; returns how many sightings were new. */
  ingest(c: Collector, progress?: { path: string; ino: number; to: number; state?: unknown; expect: { ino: number; offset: number } | null }): number | null {
    let shareable = false;
    const result = write(this.db, () => {
      if (progress) {
        const row = this.db.query("SELECT ino, offset FROM files WHERE path = ?").get(progress.path) as { ino: number; offset: number } | null;
        const same = row === null ? progress.expect === null : progress.expect !== null && row.ino === progress.expect.ino && row.offset === progress.expect.offset;
        if (!same) return null; // another indexer moved this file on; the rows it added are these same rows
      }
      const touched = new Set<string>();
      const now = this.now();
      const retentionAt = this.retentionReference(now);
      let added = 0;
      for (const s of c.sightings) if (this.insertSighting(s, retentionAt)) {
        added++;
        touched.add(s.key);
        if (!s.secret && !s.action && s.by.kind === "human" && (s.relation === "sent" || s.relation === "saved")) shareable = true;
      }
      for (const s of c.sessions.values()) this.upsertSession(s);
      for (const key of touched) this.recompute(key);
      if (progress)
        this.db
          .query("INSERT INTO files (path, ino, offset, state, indexed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET ino = excluded.ino, offset = excluded.offset, state = excluded.state, indexed_at = excluded.indexed_at")
          .run(progress.path, progress.ino, progress.to, progress.state === undefined ? null : JSON.stringify(progress.state), now.toISOString());
      return added;
    });
    if (shareable) nudgeBoard(this.db.filename);
    return result;
  }

  // ---- retention ----

  /**
   * Remove sightings past their tier's window. `dryRun` reports the same counts and changes nothing
   * but upkeep, which a prune needs done first. The work goes in steps (`pruneSteps`), resting
   * between them, so another program that writes, such as an agent's `post`, waits a step at most
   * rather than the whole prune.
   */
  prune(options: { now?: Date; dryRun?: boolean } = {}): PruneResult {
    const now = options.now ?? this.now();
    if (options.dryRun) this.drive(this.upkeepSteps());
    return this.drive(this.pruneSteps(now, options.dryRun ?? false))!;
  }

  /**
   * The same prune resting with `Bun.sleep`, so a program goes on with its other work between steps,
   * as the helper behind the panel does, and the rests last as long as asked: in a program macOS
   * runs in the background, as it runs agents' commands, `Bun.sleepSync` slept 245 ms when asked for
   * 100. Returns null, leaving the rest of the prune to the next one, when `stopped` says so between
   * steps or once `budgetMs` has passed.
   */
  pruneGently(options: { now?: Date; stopped?: () => boolean; budgetMs?: number } = {}): Promise<PruneResult | null> {
    return this.driveGently(this.pruneSteps(options.now ?? this.now(), false), options);
  }

  /** Whether `tendGently` has anything to do. */
  tendDue(): boolean {
    return !this.readOnly && (this.pruneDue() || this.upkeepDue());
  }

  /**
   * Upkeep that is waiting, then a prune if the last was more than an hour ago, as `pruneGently`
   * goes: the helper calls this beside its rounds, and indexing after every pass. Gives the prune's
   * counts when one ran to its end. Given `budgetMs`, it stops once that has passed and leaves the
   * rest for next time.
   */
  async tendGently(options: { stopped?: () => boolean; budgetMs?: number } = {}): Promise<PruneResult | null> {
    if (this.pruneDue()) return this.pruneGently({ ...options, now: this.now() });
    await this.driveGently(this.upkeepSteps(), options);
    return null;
  }

  private pruneDue(): boolean {
    if (!this.retention.automatic) return false;
    const now = this.now();
    const last = this.metaValue("pruned_at");
    return !(last && now.getTime() - Date.parse(last) < PRUNE_EVERY_MS && Date.parse(last) <= now.getTime());
  }

  /**
   * Take steps, each its own transaction, until they end, resting between them as `pruneRest` says
   * unless `rest` is false. Once `budgetMs` has passed it stops, leaving the rest (null). Work taken
   * to its end lets the log grow while it runs (`longWork`). The rests are `Bun.sleepSync`, which can
   * last twice as long as asked (`pruneGently`), so programs take whole prunes through `driveGently`.
   */
  private drive<T>(steps: Generator<void, T, void>, options: { budgetMs?: number; rest?: boolean } = {}): T | null {
    const started = performance.now();
    const end = options.budgetMs === undefined ? this.longWork() : undefined;
    let held = 0;
    try {
      for (;;) {
        const t = performance.now();
        const step = steps.next();
        if (step.done) return step.value;
        held += performance.now() - t;
        if (performance.now() - started >= (options.budgetMs ?? Infinity)) {
          steps.return(undefined as never);
          return null;
        }
        const rest = options.rest === false ? 0 : pruneRest(held);
        if (rest) {
          Bun.sleepSync(rest);
          held = 0;
        }
      }
    } finally {
      end?.();
    }
  }

  /**
   * `drive` for a program with other work to do, resting with `Bun.sleep`. It stops between steps
   * when `stopped` says so, or once `budgetMs` has passed (null).
   */
  private async driveGently<T>(steps: Generator<void, T, void>, options: { stopped?: () => boolean; budgetMs?: number } = {}): Promise<T | null> {
    const started = performance.now();
    const end = options.budgetMs === undefined ? this.longWork() : undefined;
    let held = 0;
    try {
      for (;;) {
        const t = performance.now();
        const step = steps.next();
        if (step.done) return step.value;
        held += performance.now() - t;
        if (performance.now() - started >= (options.budgetMs ?? Infinity)) {
          steps.return(undefined as never);
          return null;
        }
        const rest = pruneRest(held);
        if (rest) held = 0;
        // Without a rest too, so the program answers what came in meanwhile.
        await Bun.sleep(rest);
        if (options.stopped?.()) {
          steps.return(undefined as never);
          return null;
        }
      }
    } finally {
      end?.();
    }
  }

  /**
   * Let the log grow to LONG_WORK_LOG_PAGES while stepped work runs to its end, and copy it into the
   * store once the last such work on this connection ends or stops. Returns what ends it.
   */
  private longWork(): () => void {
    if (this.readOnly) return () => {};
    if (this.longWorks.running++ === 0) {
      this.longWorks.pages = (this.db.query("PRAGMA wal_autocheckpoint").get() as { wal_autocheckpoint: number }).wal_autocheckpoint;
      this.db.exec(`PRAGMA wal_autocheckpoint = ${LONG_WORK_LOG_PAGES}`);
    }
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      if (--this.longWorks.running > 0) return;
      try {
        this.db.exec(`PRAGMA wal_autocheckpoint = ${this.longWorks.pages}`);
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
      } catch {
        // Closed meanwhile: SQLite copies the log when the store is next written or closed.
      }
    };
  }

  // ---- upkeep ----
  //
  // What the store derives from its sightings, posts and marks (links, their state, threads, each
  // sighting's tier) is derived again when the rules or the owner's settings change, and the search
  // index is built again when the words it was built with may have changed (RULES, SEARCH_INDEX).
  // On a big store that takes seconds, so it goes in steps of about 25 ms, each its own transaction,
  // with how far it got kept in the store (meta `derive` and `reindex`): a program that opens the
  // store starts what its settings call for and spends up to 100 ms on it, the helper goes on with
  // it beside its rounds, and a prune finishes it first. Each step finds its place again inside its
  // transaction, so several programs can take steps in turn without doing one twice. Until it ends,
  // views show links derived either way and search finds only what is indexed so far.

  /**
   * Start the upkeep this program's rules, owner and SQLite call for, unless the store has it or it
   * is under way. Upkeep under way for other settings starts over for these: the program that opened
   * the store last read the settings last.
   */
  private startUpkeep(): void {
    // Progress that can't be read starts over too.
    const derive = () => {
      const p = this.progress<DeriveProgress>("derive");
      return p ? p.rules !== this.rules : this.metaValue("derive") !== undefined || this.metaValue("rules") !== this.rules;
    };
    const reindex = () => {
      const p = this.progress<ReindexProgress>("reindex");
      return p ? p.version !== this.searchVersion : this.metaValue("reindex") !== undefined || this.metaValue("search_index") !== this.searchVersion;
    };
    if (!derive() && !reindex()) return;
    write(this.db, () => {
      if (derive()) this.setMeta("derive", JSON.stringify({ rules: this.rules, phase: "tiers", after: 0 } satisfies DeriveProgress));
      if (reindex()) this.setMeta("reindex", JSON.stringify({ version: this.searchVersion, until: null, after: 0 } satisfies ReindexProgress));
    });
  }

  /** Whether upkeep this program can take is waiting: deriving or indexing again for its own settings, or sightings without a tier. */
  upkeepDue(): boolean {
    if (this.readOnly) return false;
    return (
      this.progress<DeriveProgress>("derive")?.rules === this.rules ||
      this.progress<ReindexProgress>("reindex")?.version === this.searchVersion ||
      this.db.query("SELECT 1 FROM sightings WHERE tier IS NULL LIMIT 1").get() !== null
    );
  }

  /**
   * Take all the upkeep that is waiting now, resting between steps. Programs that open the store do
   * some of it and the helper does the rest beside its rounds, so this is for tests and the command line.
   */
  upkeep(): void {
    this.drive(this.upkeepSteps());
  }

  /**
   * Derive links, their state, threads and every sighting's tier again now, as a fresh store would:
   * for a changed owner list or a new classifier, in steps as upkeep goes.
   */
  rebuildDerived(): void {
    write(this.db, () => this.setMeta("derive", JSON.stringify({ rules: this.rules, phase: "tiers", after: 0 } satisfies DeriveProgress)));
    this.upkeep();
  }

  private *upkeepSteps(): Generator<void, void, void> {
    while (this.upkeepDue() && this.upkeepStep()) yield;
  }

  /** One step of upkeep in its own transaction, which finds again what is waiting; false when nothing was. */
  private upkeepStep(): boolean {
    return write(this.db, () => this.deriveStep() || this.reindexStep() || this.tierStep());
  }

  private deriveStep(): boolean {
    const p = this.progress<DeriveProgress>("derive");
    if (p?.rules !== this.rules) return false;
    const next = (phase: DeriveProgress["phase"], after: number | string): DeriveProgress => ({ rules: this.rules, phase, after });
    let then: DeriveProgress | null;
    if (p.phase === "tiers") {
      const rows = this.db
        .query("SELECT rowid, url, relation, by_json, secret, tier FROM sightings WHERE rowid > ? ORDER BY rowid LIMIT ?")
        .all(Number(p.after), UPKEEP_STEP.tiers) as { rowid: number; url: string; relation: Relation; by_json: string; secret: number; tier: Tier | null }[];
      const update = this.db.query("UPDATE sightings SET tier = ? WHERE rowid = ?");
      const { taken, done } = takeFor(rows, UPKEEP_STEP.tiers, this.stepMs, (r) => {
        const t = tier({ url: r.url, relation: r.relation, by: JSON.parse(r.by_json), secret: !!r.secret }, this.owner);
        if (t !== r.tier) update.run(t, r.rowid);
      });
      then = done ? next("links", "") : next("tiers", rows[taken - 1]!.rowid);
    } else if (p.phase === "links") {
      const keys = this.db.query("SELECT DISTINCT key FROM sightings WHERE key > ? ORDER BY key LIMIT ?").all(String(p.after), UPKEEP_STEP.links) as { key: string }[];
      const drop = this.db.query("DELETE FROM links WHERE key = ?");
      const { taken, done } = takeFor(keys, UPKEEP_STEP.links, this.stepMs, ({ key }) => {
        drop.run(key);
        this.recompute(key);
      });
      if (done) {
        this.db.exec("DELETE FROM links WHERE NOT EXISTS (SELECT 1 FROM sightings s WHERE s.key = links.key)");
        then = next("state", "");
      } else then = next("links", keys[taken - 1]!.key);
    } else if (p.phase === "state") {
      const keys = this.db.query("SELECT DISTINCT key FROM marks WHERE key > ? ORDER BY key LIMIT ?").all(String(p.after), UPKEEP_STEP.state) as { key: string }[];
      const drop = this.db.query("DELETE FROM link_state WHERE key = ?");
      const { taken, done } = takeFor(keys, UPKEEP_STEP.state, this.stepMs, ({ key }) => {
        if (isPostKey(key)) drop.run(key);
        else this.recomputeState(key);
      });
      if (done) {
        this.db.exec("DELETE FROM link_state WHERE NOT EXISTS (SELECT 1 FROM marks m WHERE m.key = link_state.key)");
        then = next("threads", "");
      } else then = next("state", keys[taken - 1]!.key);
    } else {
      const threads = this.db.query("SELECT DISTINCT thread FROM posts WHERE thread > ? ORDER BY thread LIMIT ?").all(String(p.after), UPKEEP_STEP.threads) as { thread: string }[];
      const { taken, done } = takeFor(threads, UPKEEP_STEP.threads, this.stepMs, ({ thread }) => this.posts.recomputeThread(thread, false));
      if (done) {
        this.db.exec("DELETE FROM threads WHERE NOT EXISTS (SELECT 1 FROM posts p WHERE p.thread = threads.thread)");
        then = null;
      } else then = next("threads", threads[taken - 1]!.thread);
    }
    if (then) this.setMeta("derive", JSON.stringify(then));
    else {
      this.db.query("DELETE FROM meta WHERE name = 'derive'").run();
      this.setMeta("rules", this.rules);
    }
    return true;
  }

  private reindexStep(): boolean {
    const p = this.progress<ReindexProgress>("reindex");
    if (p?.version !== this.searchVersion) return false;
    if (p.until === null) {
      // An empty index first, in a step of its own; sightings added from now on go in as they come.
      this.db.exec("DROP TABLE IF EXISTS sightings_fts");
      this.db.exec(SEARCH_TABLE);
      const until = (this.db.query("SELECT max(rowid) AS n FROM sightings").get() as { n: number | null }).n ?? 0;
      this.setMeta("reindex", JSON.stringify({ ...p, until } satisfies ReindexProgress));
      return true;
    }
    const rows = this.db
      .query("SELECT rowid, url, label, note, context FROM sightings WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?")
      .all(p.after, p.until, UPKEEP_STEP.search) as { rowid: number; url: string; label: string | null; note: string | null; context: string | null }[];
    const add = this.db.query("INSERT INTO sightings_fts (rowid, title, address, context) VALUES (?, ?, ?, ?)");
    const { taken, done } = takeFor(rows, UPKEEP_STEP.search, this.stepMs, (r) => add.run(r.rowid, ...searchText(r)));
    if (done) {
      this.db.query("DELETE FROM meta WHERE name = 'reindex'").run();
      this.setMeta("search_index", this.searchVersion);
    } else this.setMeta("reindex", JSON.stringify({ ...p, after: rows[taken - 1]!.rowid } satisfies ReindexProgress));
    return true;
  }

  /** Give sightings without a tier their tier, as many as a step takes. */
  private tierStep(): boolean {
    const rows = this.db.query("SELECT rowid, url, relation, by_json, secret FROM sightings WHERE tier IS NULL LIMIT ?").all(UPKEEP_STEP.tiers) as {
      rowid: number; url: string; relation: Relation; by_json: string; secret: number;
    }[];
    const update = this.db.query("UPDATE sightings SET tier = ? WHERE rowid = ?");
    takeFor(rows, UPKEEP_STEP.tiers, this.stepMs, (r) => update.run(tier({ url: r.url, relation: r.relation, by: JSON.parse(r.by_json), secret: !!r.secret }, this.owner), r.rowid));
    return rows.length > 0;
  }

  /**
   * Whether every tier and the search index were made the same way, so a prune can go by the tiers
   * and take words out of the index as they went in. Not while upkeep is under way for settings
   * other than this program's: the programs with those settings finish it.
   */
  private readyToPrune(): boolean {
    return this.metaValue("derive") === undefined && this.metaValue("reindex") === undefined && this.metaValue("search_index") === this.searchVersion;
  }

  private progress<T>(name: "derive" | "reindex"): T | null {
    const value = this.metaValue(name);
    if (value === undefined) return null;
    try {
      return JSON.parse(value) as T;
    } catch {
      return null;
    }
  }

  /**
   * A prune as a series of steps, each its own transaction: at most PRUNE_STEP sightings go in each
   * and their links are worked out again; then, when it is due, the search index is merged a few
   * pages at a time; the last step takes searches and posts and records the prune. Each step finds
   * its rows again, so rows that went meanwhile (another program pruned too) are skipped, and the
   * links that left are counted as each one goes. A dry run takes every step in one transaction
   * and rolls it back. Stopping between steps leaves a store as consistent as any step does: what
   * is left goes in the next prune.
   *
   * Told to take out more words than its index holds, FTS5 refuses with SQLITE_CORRUPT_VTAB
   * ("database disk image is malformed"): the index lacks sightings the store has. It is derived
   * from them, so the prune builds it again, in steps as for a new SQLite, and goes on; `stats`
   * counts each time (searchIndexRepairs). Once a prune: a refusal after that is thrown.
   */
  private *pruneSteps(now: Date, dryRun: boolean): Generator<void, PruneResult, void> {
    // What the steps that went in took. A step that fails is rolled back and adds nothing.
    const removed = { sightings: 0, links: 0 };
    try {
      return yield* this.pruneStepsOnce(now, dryRun, removed);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "SQLITE_CORRUPT_VTAB") throw error;
    }
    write(this.db, () => {
      this.setMeta("reindex", JSON.stringify({ version: this.searchVersion, until: null, after: 0 } satisfies ReindexProgress));
      this.addToCounter("search_index_repairs");
    });
    // A dry run's steps were rolled back with it, so it counts them again.
    if (dryRun) Object.assign(removed, { sightings: 0, links: 0 });
    yield* this.upkeepSteps();
    return yield* this.pruneStepsOnce(now, dryRun, removed);
  }

  private *pruneStepsOnce(now: Date, dryRun: boolean, removed: { sightings: number; links: number }): Generator<void, PruneResult, void> {
    // Upkeep first: a prune goes by the tiers, and takes words out of the search index as they went in.
    if (!dryRun) yield* this.upkeepSteps();
    if (!this.readyToPrune()) return { ...removed, searches: 0, posts: 0, postFiles: 0, postBytes: 0, uses: 0, waitedFor: "upkeep" };
    const r = this.retention;
    const work = cutoff(now, r.workDays);
    const research = cutoff(now, r.researchDays);
    const latest = work > research ? work : research;
    if (dryRun) this.db.exec("BEGIN IMMEDIATE");
    const step = <T>(fn: () => T): T => (dryRun ? fn() : write(this.db, fn));
    try {
      // A step reads the oldest expired sightings from the tiers' index and takes their addresses,
      // each with its expired sightings, so a link is worked out again once and not once a step.
      // What a step removed is gone from the next one's read: there is no list to make first, and a
      // prune stopped part way leaves nothing to keep track of.
      const oldest = this.db.query(`SELECT key FROM sightings WHERE tier = ? AND at < ? ORDER BY at, rowid LIMIT ${PRUNE_SEEDS}`);
      const expiredOf = this.db.query(
        `SELECT rowid, url, label, note, context FROM sightings
         WHERE key = ? AND at < ? AND ((tier = 'work' AND at < ?) OR (tier = 'research' AND at < ?)) ORDER BY at LIMIT ${PRUNE_STEP}`,
      );
      const dropSighting = this.db.query("DELETE FROM sightings WHERE rowid = ?");
      const dropSightingText = this.db.query("INSERT INTO sightings_fts (sightings_fts, rowid, title, address, context) VALUES ('delete', ?, ?, ?, ?)");
      const hasLink = this.db.query("SELECT 1 FROM links WHERE key = ?");
      for (let first = true; ; first = false) {
        if (!first && !dryRun) yield;
        const took = step(() => {
          let seeds = oldest.all("work", work) as { key: string }[];
          if (!seeds.length) seeds = oldest.all("research", research) as { key: string }[];
          if (!seeds.length) return null;
          const taken = { sightings: 0, links: 0 };
          takeFor([...new Set(seeds.map((g) => g.key))], Infinity, this.stepMs, (key) => {
            const rows = expiredOf.all(key, latest, work, research) as { rowid: number; url: string; label: string | null; note: string | null; context: string | null }[];
            for (const g of rows) {
              dropSighting.run(g.rowid);
              dropSightingText.run(g.rowid, ...searchText(g));
            }
            taken.sightings += rows.length;
            const had = hasLink.get(key) !== null;
            this.recompute(key);
            if (had && hasLink.get(key) === null) taken.links++;
          });
          return taken;
        });
        if (!took) break;
        removed.sightings += took.sightings;
        removed.links += took.links;
      }
      // The search index keeps a deleted row's words until a merge reaches its oldest segment.
      // 'merge' with a negative count starts a merge of every segment and positive counts go on
      // with it, until a step changes fewer than two rows (the FTS5 manual): the index ends as
      // 'optimize' leaves it, without the store held for the whole of it.
      let compacted = false;
      if (removed.sightings && !dryRun) {
        const last = Date.parse(this.metaValue("compacted_at") ?? "");
        if (!(now.getTime() - last < COMPACT_EVERY_MS && last <= now.getTime())) {
          const merge = this.db.query("INSERT INTO sightings_fts (sightings_fts, rank) VALUES ('merge', ?)");
          const changes = this.db.query("SELECT total_changes() AS n");
          for (let pages = -MERGE_STEP, n = 0; n < 10_000; pages = MERGE_STEP, n++) {
            yield;
            const before = (changes.get() as { n: number }).n;
            step(() => merge.run(pages));
            if ((changes.get() as { n: number }).n - before < 2) break;
          }
          compacted = true;
        }
      }
      if (!dryRun) yield;
      const last = step(() => {
        if (compacted) this.setMeta("compacted_at", now.toISOString());
        // A search someone judged stays, as a test case for ranking changes; the rest go with research.
        const searches = this.db
          .query("DELETE FROM searches WHERE at < ? AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.search = searches.id)")
          .run(cutoff(now, r.researchDays)).changes;
        const posts = this.posts.prune(now);
        if (!dryRun) {
          this.setMeta("pruned_at", now.toISOString());
          if (!this.retention.automatic) this.setMeta("manual_pruned_at", now.toISOString());
        }
        return { searches, posts };
      });
      if (dryRun) this.db.exec("ROLLBACK");
      // Files go once the rows that held them are gone. A folder that can't go now (or a crash in
      // between) leaves one no row claims, and a later prune removes it, so this never fails the prune.
      else {
        try {
          this.posts.removeFolders(last.posts.folders, now);
        } catch {
          // left for the next prune
        }
      }
      const p = last.posts;
      return { ...removed, searches: last.searches, posts: p.posts, postFiles: p.files, postBytes: p.bytes, uses: p.uses };
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** A count the store keeps by name, such as how many handed-in records it has taken in. */
  counter(name: string): number {
    return Number(this.metaValue(`count:${name}`) ?? 0) || 0;
  }

  addToCounter(name: string, by = 1): void {
    this.db
      .query("INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)")
      .run(`count:${name}`, String(by), by);
  }

  /** Keep one short line by name, such as why the last handed-in record was refused. */
  setRemark(name: string, value: string): void {
    this.setMeta(`remark:${name}`, value.slice(0, 200));
  }

  remark(name: string): string | null {
    return this.metaValue(`remark:${name}`) ?? null;
  }

  /** When a transcript was last read into the store, or null when none has been. */
  lastIndexedAt(): string | null {
    return (this.db.query("SELECT max(indexed_at) AS at FROM files").get() as { at: string | null }).at;
  }

  /** When the person last looked at For you. Posts that arrived before then are not new to them. */
  forYouSeen(): string | null {
    return this.metaValue("foryou_seen") ?? null;
  }

  /**
   * The person looked at For you, showing what had arrived by `through`. Never later than now, and
   * never earlier than a look already recorded. Returns the time kept.
   */
  markForYouSeen(through: Date): string {
    const now = this.now();
    const at = (through.getTime() > now.getTime() || Number.isNaN(through.getTime()) ? now : through).toISOString();
    const kept = this.forYouSeen();
    if (kept && kept >= at) return kept;
    this.setMeta("foryou_seen", at);
    return at;
  }

  private metaValue(name: string): string | undefined {
    return (this.db.query("SELECT value FROM meta WHERE name = ?").get(name) as { value: string } | null)?.value;
  }

  private setMeta(name: string, value: string): void {
    this.db.query("INSERT INTO meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
  }

  /** When a link leaves the store unless it is seen again or saved; null when it stays for good. */
  keptUntil(key: string): string | null {
    if (!this.retention.automatic) return null;
    const rows = this.db.query("SELECT tier, max(at) AS at FROM sightings WHERE key = ? GROUP BY tier").all(key) as { tier: Tier; at: string }[];
    if (!rows.length || rows.some((x) => x.tier === "keep")) return null;
    return new Date(Math.max(...rows.map((x) => expiresAt(x.tier, x.at, this.retention)!.getTime()))).toISOString();
  }

  /** Forget where reading stopped in these transcripts. Reading one again adds nothing twice. */
  forgetFiles(paths: string[]): void {
    if (!paths.length) return;
    write(this.db, () => {
      const drop = this.db.query("DELETE FROM files WHERE path = ?");
      for (const p of paths) drop.run(p);
    });
  }

  filePaths(): string[] {
    return (this.db.query("SELECT path FROM files").all() as { path: string }[]).map((r) => r.path);
  }

  fileProgress(path: string): { ino: number; offset: number; state: unknown } | null {
    const row = this.db.query("SELECT ino, offset, state FROM files WHERE path = ?").get(path) as { ino: number; offset: number; state: string | null } | null;
    return row ? { ino: row.ino, offset: row.offset, state: row.state ? JSON.parse(row.state) : undefined } : null;
  }

  /**
   * Someone asked to keep an address. Returns the sighting, or null when it is not a web address.
   * With `id`, saving the same thing twice adds one sighting. `secret` says a credential was
   * already replaced in the address before it got here, which the address alone no longer shows.
   */
  save(input: { url: string; by: Principal; note?: string; title?: string; session?: string; project?: string; source: string; at?: string; id?: string; secret?: boolean }): Sighting | null {
    const c = canonicalize(input.url.trim());
    if (!c) return null;
    const s: Sighting = {
      id: `save-${input.id ?? this.clock.tick()}`,
      key: c.key,
      url: c.url,
      at: input.at ?? new Date().toISOString(),
      relation: "saved",
      by: input.by,
      source: input.source,
      session: input.session,
      project: input.project,
      device: this.device.id,
      label: input.title?.trim() ? scrubText(input.title.trim()).slice(0, 300) : undefined,
      note: input.note?.trim() ? scrubText(input.note.trim()).slice(0, 2000) : undefined,
      secret: c.secret || !!input.secret,
      action: c.action,
    };
    write(this.db, () => {
      this.insertSighting(s);
      this.recompute(s.key);
    });
    if (s.by.kind === "human" && !s.secret && !s.action) nudgeBoard(this.db.filename);
    return s;
  }

  // ---- marks ----

  /**
   * Record what someone changed about a link. `made` is for a change made earlier and applied now
   * (records.ts): its own id, so applying it twice adds one mark, and the stamp of when it was made.
   */
  mark(key: string, field: MarkField, value: unknown, made?: { id: string; stamp: string }): Mark {
    const stamp = made?.stamp ?? this.clock.tick();
    // Move this clock past a stamp made elsewhere, so the next change made here is later than it
    // even within the same millisecond.
    if (made) this.clock.observe(made.stamp);
    const clean = field === "title" && typeof value === "string" ? scrubText(value.trim()).slice(0, 300) : value;
    const m: Mark = { id: made?.id ?? `${stamp}`, key, field, value: JSON.stringify(clean), stamp, device: this.device.id };
    write(this.db, () => {
      this.db.query("INSERT OR IGNORE INTO marks (id, key, field, value, stamp, device) VALUES (?, ?, ?, ?, ?, ?)").run(m.id, m.key, m.field, m.value, m.stamp, m.device);
      this.recomputeState(key);
    });
    if (field !== "read") nudgeBoard(this.db.filename);
    return m;
  }

  recomputeState(key: string): void {
    const latest = (field: MarkField) =>
      (this.db.query("SELECT value FROM marks WHERE key = ? AND field = ? ORDER BY stamp DESC LIMIT 1").get(key, field) as { value: string } | null)?.value;
    const archived = latest("archived");
    const read = latest("read");
    const title = latest("title");
    const parsed = (v: string | undefined) => (v === undefined ? undefined : JSON.parse(v));
    this.db
      .query("INSERT INTO link_state (key, archived, read_at, title) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET archived = excluded.archived, read_at = excluded.read_at, title = excluded.title")
      .run(key, parsed(archived) ? 1 : 0, parsed(read) ?? null, parsed(title) || null);
  }

  // ---- derived link rows ----

  /** Recompute one link from its sightings. The only code that writes `links`. */
  recompute(key: string): void {
    const rows = this.db
      .query("SELECT url, at, relation, by_kind, by_json, session, label, note, secret, action FROM sightings WHERE key = ? ORDER BY at, id")
      .all(key) as { url: string; at: string; relation: Relation; by_kind: string; by_json: string; session: string | null; label: string | null; note: string | null; secret: number; action: number }[];
    if (!rows.length) {
      this.db.query("DELETE FROM links WHERE key = ?").run(key);
      return;
    }
    const human = rows.filter((r) => r.by_kind === "human");
    const preferred = human.at(-1) ?? rows.at(-1)!;
    const c = canonicalize(preferred.url) ?? canonicalize(rows.at(-1)!.url);
    if (!c) return;
    c.secret = rows.some((r) => r.secret);
    c.action = rows.some((r) => r.action);
    const k = classify(c, this.owner);
    const authors = new Map<string, Author>();
    let agentSent = 0;
    let subagentOnly = true;
    for (const r of rows) {
      const by = JSON.parse(r.by_json) as Principal;
      const name = authorName(by);
      const a = authors.get(name) ?? { kind: by.kind, name, count: 0 };
      a.count++;
      authors.set(name, a);
      if (by.kind === "agent" && !by.subagent && r.relation === "sent") agentSent++;
      if (!(by.kind === "agent" && (by.subagent || by.via === "subagent-brief"))) subagentOnly = false;
    }
    const savedTitle = rows.filter((r) => r.relation === "saved" && r.label).at(-1)?.label;
    const labels = new Map<string, number>();
    for (const r of rows) if (r.label) labels.set(r.label, (labels.get(r.label) ?? 0) + 1);
    const label = [...labels].sort((a, b) => b[1] - a[1])[0]?.[0];
    const title = savedTitle ?? label ?? k.label;
    const count = (p: (r: (typeof rows)[number]) => boolean) => rows.filter(p).length;
    this.db
      .query(
        `INSERT OR REPLACE INTO links (key, url, host, kind, own, repo, title, first_at, last_at, sightings, sessions, human, agent, automation,
           human_sent, agent_sent, visited, mentioned, saved, subagent_only, noise, secret, action, authors)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key, c.url, c.host, k.kind, k.own ? 1 : 0, k.repo ?? null, title, rows[0]!.at, rows.at(-1)!.at, rows.length,
        new Set(rows.map((r) => r.session).filter(Boolean)).size,
        human.length, count((r) => r.by_kind === "agent"), count((r) => r.by_kind === "automation"),
        count((r) => r.by_kind === "human" && r.relation === "sent"), agentSent,
        count((r) => r.relation === "visited"), count((r) => r.relation === "mentioned"), count((r) => r.relation === "saved"),
        subagentOnly ? 1 : 0, noiseReason(k, c), c.secret ? 1 : 0, c.action ? 1 : 0,
        JSON.stringify([...authors.values()].sort((a, b) => b.count - a.count)),
      );
  }

  // ---- reading ----

  link(key: string): LinkRow | null {
    return this.db
      .query("SELECT l.*, s.archived, s.read_at, s.title AS custom_title FROM links l LEFT JOIN link_state s ON s.key = l.key WHERE l.key = ?")
      .get(key) as LinkRow | null;
  }

  /** Find a link by its address, canonical key or a unique key prefix. */
  resolve(ref: string): LinkRow | null {
    const c = canonicalize(ref.trim());
    if (c) return this.link(c.key);
    return this.link(ref);
  }

  sightingsOf(key: string): (Sighting & { sessionTitle: string | null })[] {
    const rows = this.db
      .query(
        `SELECT s.*, ss.title AS session_title FROM sightings s LEFT JOIN sessions ss ON ss.id = s.session WHERE s.key = ? ORDER BY s.at DESC, s.id`,
      )
      .all(key) as any[];
    return rows.map((r) => ({
      id: r.id, key: r.key, url: r.url, at: r.at, relation: r.relation, by: JSON.parse(r.by_json), source: r.source,
      session: r.session ?? undefined, project: r.project ?? undefined, device: r.device, label: r.label ?? undefined,
      context: r.context ?? undefined, note: r.note ?? undefined, secret: !!r.secret, action: !!r.action, sessionTitle: r.session_title,
    }));
  }

  stats(): {
    sightings: number; tiers: Record<Tier, number>; links: number; readingList: number; sessions: number; files: number; marks: number; searches: number; feedback: number;
    posts: ReturnType<PostStore["stats"]>; searchIndexRepairs: number; handedIn: { taken: number; refused: number; lastRefused: string | null };
  } {
    const one = (sql: string) => (this.db.query(sql).get() as { n: number }).n;
    const tiers = Object.fromEntries(TIERS.map((t) => [t, 0])) as Record<Tier, number>;
    for (const r of this.db.query("SELECT tier, count(*) AS n FROM sightings GROUP BY tier").all() as { tier: Tier; n: number }[]) tiers[r.tier] = r.n;
    return {
      sightings: one("SELECT count(*) AS n FROM sightings"),
      tiers,
      links: one("SELECT count(*) AS n FROM links"),
      readingList: one(`SELECT count(*) AS n FROM links l LEFT JOIN link_state s ON s.key = l.key WHERE ${READING_LIST} AND coalesce(s.archived, 0) = 0`),
      sessions: one("SELECT count(*) AS n FROM sessions"),
      files: one("SELECT count(*) AS n FROM files"),
      marks: one("SELECT count(*) AS n FROM marks"),
      searches: one("SELECT count(*) AS n FROM searches"),
      feedback: one("SELECT count(*) AS n FROM feedback"),
      posts: this.posts.stats(),
      // Times a prune found the search index out of step with the sightings and built it again.
      searchIndexRepairs: this.counter("search_index_repairs"),
      // Records sessions that could not write the store handed in (records.ts).
      handedIn: { taken: this.counter("handed_in"), refused: this.counter("refused"), lastRefused: this.remark("refused") },
    };
  }

  // ---- merging devices ----

  /** Everything this store holds that another device could lack, as JSON lines. */
  *exportLines(): Generator<string> {
    for (const r of this.db.query("SELECT * FROM sightings ORDER BY rowid").iterate() as Iterable<any>) {
      const { rowid: _r, by_json, by_kind: _k, tier: _t, secret, action, ...rest } = r;
      yield JSON.stringify({ t: "sighting", ...rest, by: JSON.parse(by_json), secret: !!secret, action: !!action });
    }
    for (const r of this.db.query("SELECT * FROM marks ORDER BY stamp").iterate() as Iterable<any>) {
      const { post_link_key, ...mark } = r;
      yield JSON.stringify({ t: "mark", ...mark, ...(post_link_key ? { post_link_key } : {}) });
    }
    for (const r of this.db.query("SELECT * FROM sessions ORDER BY id").iterate() as Iterable<any>) yield JSON.stringify({ t: "session", ...r });
    for (const r of this.db.query("SELECT * FROM searches ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "search", ...r });
    for (const r of this.db.query("SELECT * FROM feedback ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "feedback", ...r });
    if (!this.posts.available) return;
    // A post's files stay on this device; another one gets the post without them.
    for (const r of this.db.query("SELECT * FROM posts ORDER BY at, id").iterate() as Iterable<any>) {
      const { by_json, by_kind: _k, files_here: _h, source: _s, link_key: _l, open, ...rest } = r;
      yield JSON.stringify({ t: "post", ...rest, by: JSON.parse(by_json), open: !!open });
    }
    // Export reads. Drawer requests, including the original open/close verbs, belong to this Mac.
    for (const r of this.db.query("SELECT * FROM uses WHERE what IN ('brief', 'show', 'copy') ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "use", ...r });
  }

  /**
   * Union another device's export into this store. With automatic retention on, apply the same
   * limits to imports as to local sightings.
   */
  importLines(lines: Iterable<string>): { sightings: number; marks: number; posts: number } {
    let sightings = 0;
    let marks = 0;
    let posts = 0;
    const postArchiveKeys = new Set<string>();
    const now = this.now();
    write(this.db, () => {
      const retentionAt = this.retentionReference(now);
      const touched = new Set<string>();
      const states = new Set<string>();
      const threads = new Set<string>();
      for (const line of lines) {
        if (!line.trim()) continue;
        const r = JSON.parse(line);
        if (r.t === "sighting") {
          const s: Sighting = {
            id: r.id, key: r.key, url: r.url, at: r.at, relation: r.relation, by: r.by, source: r.source, session: r.session ?? undefined,
            project: r.project ?? undefined, device: r.device, label: r.label ?? undefined, context: r.context ?? undefined, note: r.note ?? undefined,
            secret: !!r.secret, action: !!r.action,
          };
          if (this.insertSighting(s, retentionAt)) {
            sightings++;
            touched.add(s.key);
          }
        } else if (r.t === "mark") {
          const key = r.field === "archived" && isPostKey(r.key) &&
            typeof r.post_link_key === "string" && /^[a-f0-9]{32}$/.test(r.post_link_key) ? r.post_link_key : null;
          const changed = key ? this.posts.importArchive(r, key) :
            this.db.query("INSERT OR IGNORE INTO marks (id, key, field, value, stamp, device) VALUES (?, ?, ?, ?, ?, ?)")
              .run(r.id, r.key, r.field, r.value, r.stamp, r.device).changes > 0;
          if (changed) {
            marks++;
            if (key) postArchiveKeys.add(key);
            if (isPostKey(r.key)) threads.add(r.key.slice("post:".length));
            else states.add(r.key);
            this.clock.observe(r.stamp);
          }
        } else if (r.t === "session") {
          this.upsertSession({ id: r.id, source: r.source, title: r.title ?? undefined, authoritativeTitle: !!r.title_final, project: r.project ?? undefined, device: r.device, firstAt: r.first_at ?? undefined, lastAt: r.last_at ?? undefined });
        } else if (r.t === "search" || r.t === "feedback") {
          // Both are written once and never changed, so the first copy of an id is the only one.
          const table = r.t === "search" ? "searches" : "feedback";
          const columns = (r.t === "search" ? SEARCH_COLUMNS : FEEDBACK_COLUMNS).filter((c) => r[c] !== undefined);
          this.db.query(`INSERT OR IGNORE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => r[c]));
        } else if (r.t === "post") {
          // Posts are written once, so the first copy of an id is the only one. Their files stay
          // on the device that has them.
          const columns = POST_COLUMNS.filter((c) => r[c] !== undefined);
          const res = this.db
            .query(`INSERT OR IGNORE INTO posts (${columns.join(", ")}, by_kind, by_json, open, source, files_here, link_key) VALUES (${columns.map(() => "?").join(", ")}, ?, ?, ?, 'import', 0, ?)`)
            .run(...columns.map((c) => r[c]), r.by?.kind ?? "agent", JSON.stringify(r.by ?? { kind: "agent" }), r.open ? 1 : 0, postLinkKey(r.kind, r.url));
          if (res.changes) {
            posts++;
            threads.add(r.thread);
          }
        } else if (r.t === "use" && (r.what === "brief" || r.what === "show" || r.what === "copy")) {
          const columns = USE_COLUMNS.filter((c) => r[c] !== undefined);
          this.db.query(`INSERT OR IGNORE INTO uses (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => r[c]));
        }
      }
      for (const key of touched) this.recompute(key);
      for (const key of states) this.recomputeState(key);
      for (const thread of threads) this.posts.recomputeThread(thread);
      for (const key of postArchiveKeys) this.posts.refreshAddress(key);
    });
    if (this.retention.automatic) this.prune({ now });
    return { sightings, marks, posts };
  }
}

const SEARCH_COLUMNS = ["id", "at", "by_kind", "app", "session", "command", "query", "filters", "results"];
const FEEDBACK_COLUMNS = ["id", "at", "search", "verdict", "keys", "noise", "found", "found_key", "found_seen", "found_rank", "note", "by_kind", "app", "session"];
const POST_COLUMNS = ["id", "thread", "kind", "at", "title", "why", "url", "body", "name", "scope", "place", "folder", "files", "entry", "bytes", "session", "oh_session", "device"];
const USE_COLUMNS = ["id", "at", "what", "by_kind", "app", "session", "scope", "post", "shown", "oh_session"];

/**
 * Links in the reading list: anything saved, and what people and agents sent that is not work
 * noise. A person's own PRs, previews and dashboards stay out even when they sent them (they
 * paste those to get work done, not to read later); search still finds them and `work` lists them.
 */
export const READING_LIST = "(l.saved > 0 OR (l.noise IS NULL AND l.human_sent + l.agent_sent > 0))";
