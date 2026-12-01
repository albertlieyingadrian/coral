/**
 * The Sponge store: one SQLite file shared by every session on this device.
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
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { Clock } from "@hraness/coral/hlc";
import { openStore, openStoreToRead, write, type Migration } from "@hraness/coral/sqlite";
import type { Collector } from "./extract/collect.ts";
import { PostStore, isPostKey } from "./post-store.ts";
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
        -- Links the person opened from Sponge's page (OPENED in foryou.ts), without reading what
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

/** Empty the search index and fill it again from the sightings. */
function reindexSearch(db: Database): void {
  db.exec("DROP TABLE IF EXISTS sightings_fts");
  db.exec(SEARCH_TABLE);
  const addSighting = db.query("INSERT INTO sightings_fts (rowid, title, address, context) VALUES (?, ?, ?, ?)");
  for (const r of db.query("SELECT rowid, url, label, note, context FROM sightings").iterate() as Iterable<{ rowid: number; url: string; label: string | null; note: string | null; context: string | null }>)
    addSighting.run(r.rowid, ...searchText(r));
  db.query("INSERT INTO meta (name, value) VALUES ('search_index', ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(searchIndexVersion(db));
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
}

const LATEST = Math.max(...MIGRATIONS.map((m) => m.version));
/** The oldest schema whose tables every read here can rely on. */
const OLDEST_READABLE = 3;

/** A store opened to read is at a schema older than this build can read. */
export class StoreOutdatedError extends Error {
  constructor(readonly found: number) {
    super(`Sponge's store is from an older version (schema ${found}). It is upgraded the next time Sponge runs where it may write.`);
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
}

/** A full prune runs at most this often from indexing; writes never add what is already expired. */
const PRUNE_EVERY_MS = 36e5;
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
  readonly now: () => Date;
  /** Opened to read only (StoreOptions.readOnly). */
  readonly readOnly: boolean;
  /** The schema the store is at: the newest, unless it was opened to read before anyone upgraded it. */
  readonly schema: number;
  /** Posts and notes, and their files. */
  readonly posts: PostStore;

  constructor(path: string, readonly owner: Owner, options: StoreOptions = {}) {
    this.retention = { ...DEFAULT_RETENTION, ...options.retention };
    this.now = options.now ?? (() => new Date());
    this.readOnly = !!options.readOnly;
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
      if (this.metaValue("rules") !== rulesVersion(this.owner)) this.rebuildDerived();
      if (this.db.query("SELECT 1 FROM sightings WHERE tier IS NULL LIMIT 1").get()) write(this.db, () => this.assignTiers());
      if (this.metaValue("search_index") !== searchIndexVersion(this.db)) write(this.db, () => reindexSearch(this.db));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- writing sightings ----

  /** Give every sighting without a tier its tier. */
  private assignTiers(): void {
    const rows = this.db.query("SELECT rowid, url, relation, by_json, secret FROM sightings WHERE tier IS NULL").all() as { rowid: number; url: string; relation: Relation; by_json: string; secret: number }[];
    const update = this.db.query("UPDATE sightings SET tier = ? WHERE rowid = ?");
    for (const r of rows) update.run(tier({ url: r.url, relation: r.relation, by: JSON.parse(r.by_json), secret: !!r.secret }, this.owner), r.rowid);
  }

  /** Add a sighting unless it is already stored, or, given `now`, already past its retention. */
  private insertSighting(s: Sighting, now?: Date): boolean {
    const t = tier(s, this.owner);
    if (now && expired(t, s.at, this.retention, now)) return false;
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
    return write(this.db, () => {
      if (progress) {
        const row = this.db.query("SELECT ino, offset FROM files WHERE path = ?").get(progress.path) as { ino: number; offset: number } | null;
        const same = row === null ? progress.expect === null : progress.expect !== null && row.ino === progress.expect.ino && row.offset === progress.expect.offset;
        if (!same) return null; // another indexer moved this file on; the rows it added are these same rows
      }
      const touched = new Set<string>();
      const now = this.now();
      let added = 0;
      for (const s of c.sightings) if (this.insertSighting(s, now)) {
        added++;
        touched.add(s.key);
      }
      for (const s of c.sessions.values()) this.upsertSession(s);
      for (const key of touched) this.recompute(key);
      if (progress)
        this.db
          .query("INSERT INTO files (path, ino, offset, state, indexed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET ino = excluded.ino, offset = excluded.offset, state = excluded.state, indexed_at = excluded.indexed_at")
          .run(progress.path, progress.ino, progress.to, progress.state === undefined ? null : JSON.stringify(progress.state), now.toISOString());
      return added;
    });
  }

  // ---- retention ----

  /** Remove sightings past their tier's window. `dryRun` reports the same counts and changes nothing. */
  prune(options: { now?: Date; dryRun?: boolean } = {}): PruneResult {
    const now = options.now ?? this.now();
    const r = this.retention;
    let result: PruneResult;
    let folders: string[];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const before = (this.db.query("SELECT count(*) AS n FROM links").get() as { n: number }).n;
      const gone = this.db
        .query("SELECT rowid, key, url, label, note, context FROM sightings WHERE (tier = 'work' AND at < ?) OR (tier = 'research' AND at < ?)")
        .all(cutoff(now, r.workDays), cutoff(now, r.researchDays)) as { rowid: number; key: string; url: string; label: string | null; note: string | null; context: string | null }[];
      const dropSighting = this.db.query("DELETE FROM sightings WHERE rowid = ?");
      const dropSightingText = this.db.query("INSERT INTO sightings_fts (sightings_fts, rowid, title, address, context) VALUES ('delete', ?, ?, ?, ?)");
      for (const g of gone) {
        dropSighting.run(g.rowid);
        dropSightingText.run(g.rowid, ...searchText(g));
      }
      for (const key of new Set(gone.map((g) => g.key))) this.recompute(key);
      if (gone.length && !options.dryRun) {
        const last = Date.parse(this.metaValue("compacted_at") ?? "");
        if (!(now.getTime() - last < COMPACT_EVERY_MS && last <= now.getTime())) {
          this.db.exec("INSERT INTO sightings_fts (sightings_fts) VALUES ('optimize')");
          this.setMeta("compacted_at", now.toISOString());
        }
      }
      const after = (this.db.query("SELECT count(*) AS n FROM links").get() as { n: number }).n;
      // A search someone judged stays, as a test case for ranking changes; the rest go with research.
      const searches = this.db
        .query("DELETE FROM searches WHERE at < ? AND NOT EXISTS (SELECT 1 FROM feedback f WHERE f.search = searches.id)")
        .run(cutoff(now, r.researchDays)).changes;
      const posts = this.posts.prune(now);
      if (!options.dryRun) this.setMeta("pruned_at", now.toISOString());
      this.db.exec(options.dryRun ? "ROLLBACK" : "COMMIT");
      result = { sightings: gone.length, links: before - after, searches, posts: posts.posts, postFiles: posts.files, postBytes: posts.bytes, uses: posts.uses };
      folders = posts.folders;
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
    // Files go once the rows that held them are gone. A folder that can't go now (or a crash in
    // between) leaves one no row claims, and a later prune removes it, so this never fails the prune.
    if (!options.dryRun) {
      try {
        this.posts.removeFolders(folders, now);
      } catch {
        // left for the next prune
      }
    }
    return result;
  }

  /** Prune if the last prune was more than an hour ago. Indexing calls this after every pass. */
  maybePrune(): PruneResult | null {
    const now = this.now();
    const last = this.metaValue("pruned_at");
    if (last && now.getTime() - Date.parse(last) < PRUNE_EVERY_MS && Date.parse(last) <= now.getTime()) return null;
    return this.prune({ now });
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
    return m;
  }

  private recomputeState(key: string): void {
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

  /** Recompute every derived row, retention tier and search index, for a changed owner list or a new classifier. */
  rebuildDerived(): void {
    write(this.db, () => {
      this.db.exec("UPDATE sightings SET tier = NULL");
      this.assignTiers();
      reindexSearch(this.db);
      this.db.exec("DELETE FROM links; DELETE FROM link_state;");
      for (const { key } of this.db.query("SELECT DISTINCT key FROM sightings").all() as { key: string }[]) this.recompute(key);
      for (const { key } of this.db.query("SELECT DISTINCT key FROM marks").all() as { key: string }[]) if (!isPostKey(key)) this.recomputeState(key);
      this.posts.rebuildThreads();
      this.setMeta("rules", rulesVersion(this.owner));
    });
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
    posts: ReturnType<PostStore["stats"]>; handedIn: { taken: number; refused: number; lastRefused: string | null };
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
    for (const r of this.db.query("SELECT * FROM marks ORDER BY stamp").iterate() as Iterable<any>) yield JSON.stringify({ t: "mark", ...r });
    for (const r of this.db.query("SELECT * FROM sessions ORDER BY id").iterate() as Iterable<any>) yield JSON.stringify({ t: "session", ...r });
    for (const r of this.db.query("SELECT * FROM searches ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "search", ...r });
    for (const r of this.db.query("SELECT * FROM feedback ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "feedback", ...r });
    if (!this.posts.available) return;
    // A post's files stay on this device; another one gets the post without them.
    for (const r of this.db.query("SELECT * FROM posts ORDER BY at, id").iterate() as Iterable<any>) {
      const { by_json, by_kind: _k, files_here: _h, source: _s, open, ...rest } = r;
      yield JSON.stringify({ t: "post", ...rest, by: JSON.parse(by_json), open: !!open });
    }
    for (const r of this.db.query("SELECT * FROM uses ORDER BY at, id").iterate() as Iterable<any>) yield JSON.stringify({ t: "use", ...r });
  }

  /**
   * Union another device's export into this store, then apply this store's retention. Order and
   * repetition do not matter, and an export from before a prune merges to the same rows as one
   * from after it.
   */
  importLines(lines: Iterable<string>): { sightings: number; marks: number; posts: number } {
    let sightings = 0;
    let marks = 0;
    let posts = 0;
    const now = this.now();
    write(this.db, () => {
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
          if (this.insertSighting(s, now)) {
            sightings++;
            touched.add(s.key);
          }
        } else if (r.t === "mark") {
          const res = this.db.query("INSERT OR IGNORE INTO marks (id, key, field, value, stamp, device) VALUES (?, ?, ?, ?, ?, ?)").run(r.id, r.key, r.field, r.value, r.stamp, r.device);
          if (res.changes) {
            marks++;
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
            .query(`INSERT OR IGNORE INTO posts (${columns.join(", ")}, by_kind, by_json, open, source, files_here) VALUES (${columns.map(() => "?").join(", ")}, ?, ?, ?, 'import', 0)`)
            .run(...columns.map((c) => r[c]), r.by?.kind ?? "agent", JSON.stringify(r.by ?? { kind: "agent" }), r.open ? 1 : 0);
          if (res.changes) {
            posts++;
            threads.add(r.thread);
          }
        } else if (r.t === "use") {
          const columns = USE_COLUMNS.filter((c) => r[c] !== undefined);
          this.db.query(`INSERT OR IGNORE INTO uses (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => r[c]));
        }
      }
      for (const key of touched) this.recompute(key);
      for (const key of states) this.recomputeState(key);
      for (const thread of threads) this.posts.recomputeThread(thread);
    });
    this.prune({ now });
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
