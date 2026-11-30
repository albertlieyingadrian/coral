/**
 * Finding links: full-text search over every sighting's title, address and surrounding text, and
 * over what tools reported about each page (search titles, fetch summaries), grouped by link,
 * plus the list views.
 *
 * Ranking is BM25 (sightings: title 6×, address 3×, context 1×; pages: title 6×, text 1×), keeping
 * each link's best row, then nudged by what a person did with the link: sent or saved it, seen it
 * in many sessions, seen it recently. Work noise (own PRs, CI, dashboards) is ranked lower, not
 * hidden.
 */
import { READING_LIST, type LinkRow, type LinksStore, type Author } from "./store.ts";
import type { Principal, Relation } from "./types.ts";

export type View = "reading" | "visited" | "work" | "saved" | "archived" | "all";
export const VIEWS: readonly View[] = ["reading", "visited", "work", "saved", "archived", "all"];

export interface Query {
  text?: string;
  /** Default: `reading` for a list, every link for a search. */
  view?: View;
  /** Only links someone of this kind sent, saved or opened. */
  by?: Principal["kind"];
  kinds?: string[];
  host?: string;
  /** ISO time: only links seen since then. */
  since?: string;
  session?: string;
  /** Leave out every sighting from this session (for held-out evaluation). */
  excludeSession?: string;
  /** Rank by text match alone, without the boosts (for evaluation). */
  textOnly?: boolean;
  /** Search as of this ISO time: later sightings are ignored, for evaluation without hindsight. */
  until?: string;
  limit?: number;
  offset?: number;
}

export interface Hit {
  link: LinkRow;
  authors: Author[];
  title: string;
  score?: number;
  /** What a tool reported about the page, when that is what matched the search. */
  about?: string;
  /** The sighting that best explains the result: the best text match, or the latest one a person made. */
  best?: { at: string; relation: Relation; by: Principal; context?: string; note?: string; session?: string; sessionTitle?: string | null; project?: string };
}

const STOP = new Set(
  "a an and are as at be but by find for from get give had has have how i in into is it its link links me my of on or our page pages saved sent show that the their them there these this to url urls was we what when where which who why with you your about any some".split(" "),
);

export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 16);
}

export function ftsQuery(words: string[], mode: "and" | "or"): string | null {
  const useful = words.filter((w) => !STOP.has(w));
  const list = mode === "and" ? useful : useful.length ? useful : words;
  if (!list.length) return null;
  return list.map((w) => (w.length >= 3 ? `"${w}"*` : `"${w}"`)).join(mode === "and" ? " AND " : " OR ");
}

function viewWhere(view: View | undefined): string {
  switch (view) {
    case "reading":
      return `${READING_LIST} AND coalesce(s.archived, 0) = 0`;
    case "visited":
      return "l.visited > 0 AND coalesce(s.archived, 0) = 0";
    case "work":
      return "l.noise IS NOT NULL AND coalesce(s.archived, 0) = 0";
    case "saved":
      return "l.saved > 0";
    case "archived":
      return "coalesce(s.archived, 0) = 1";
    default:
      return "1";
  }
}

function filters(q: Query): { sql: string; params: (string | number)[] } {
  const parts: string[] = [viewWhere(q.view)];
  const params: (string | number)[] = [];
  if (q.by === "human") parts.push("l.human > 0");
  if (q.by === "agent") parts.push("l.agent > 0");
  if (q.by === "automation") parts.push("l.automation > 0");
  if (q.kinds?.length) {
    parts.push(`l.kind IN (${q.kinds.map(() => "?").join(",")})`);
    params.push(...q.kinds);
  }
  if (q.host) {
    parts.push("(l.host = ? OR l.host LIKE ?)");
    params.push(q.host.replace(/^www\./, ""), `%.${q.host.replace(/^www\./, "")}`);
  }
  if (q.since) {
    parts.push("l.last_at >= ?");
    params.push(q.since);
  }
  if (q.session) {
    parts.push("EXISTS (SELECT 1 FROM sightings x WHERE x.key = l.key AND x.session = ?)");
    params.push(q.session);
  }
  return { sql: parts.join(" AND "), params };
}

const SELECT_LINK = "SELECT l.*, s.archived, s.read_at, s.title AS custom_title FROM links l LEFT JOIN link_state s ON s.key = l.key";

interface SightingRow {
  rowid: number;
  key: string;
  at: string;
  relation: Relation;
  by_json: string;
  context: string | null;
  note: string | null;
  session: string | null;
  session_title: string | null;
  project: string | null;
}

function best(r: SightingRow | undefined): Hit["best"] {
  if (!r) return undefined;
  return {
    at: r.at, relation: r.relation, by: JSON.parse(r.by_json), context: r.context ?? undefined, note: r.note ?? undefined,
    session: r.session ?? undefined, sessionTitle: r.session_title, project: r.project ?? undefined,
  };
}

function toHit(link: LinkRow, sighting: SightingRow | undefined, score?: number, about?: string): Hit {
  return { link, authors: JSON.parse(link.authors), title: link.custom_title || link.title, score, best: best(sighting), ...(about ? { about } : {}) };
}

/** The latest sighting of each link, preferring what a person did. */
function latestSightings(store: LinksStore, keys: string[]): Map<string, SightingRow> {
  const out = new Map<string, SightingRow>();
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    const rows = store.db
      .query(
        `SELECT x.rowid, x.key, x.at, x.relation, x.by_json, x.context, x.note, x.session, x.project, ss.title AS session_title
         FROM sightings x LEFT JOIN sessions ss ON ss.id = x.session
         WHERE x.key IN (${chunk.map(() => "?").join(",")})
         ORDER BY (x.by_kind = 'human' OR x.relation = 'saved') DESC, x.at DESC`,
      )
      .all(...chunk) as SightingRow[];
    for (const r of rows) if (!out.has(r.key)) out.set(r.key, r);
  }
  return out;
}

export function list(store: LinksStore, q: Query = {}): Hit[] {
  const { sql, params } = filters({ ...q, view: q.view ?? "reading" });
  const rows = store.db
    .query(`${SELECT_LINK} WHERE ${sql} ORDER BY l.last_at DESC LIMIT ? OFFSET ?`)
    .all(...params, q.limit ?? 50, q.offset ?? 0) as LinkRow[];
  const latest = latestSightings(store, rows.map((r) => r.key));
  return rows.map((r) => toHit(r, latest.get(r.key)));
}

export function count(store: LinksStore, q: Query = {}): number {
  const { sql, params } = filters({ ...q, view: q.view ?? "reading" });
  return (store.db.query(`SELECT count(*) AS n FROM links l LEFT JOIN link_state s ON s.key = l.key WHERE ${sql}`).get(...params) as { n: number }).n;
}

export function search(store: LinksStore, q: Query): Hit[] {
  const words = terms(q.text ?? "");
  if (!words.length) return list(store, q);
  const limit = q.limit ?? 20;
  const candidates = new Map<string, { score: number; all: boolean; rowid: number | null; about: string | null }>();
  // Sightings left out for evaluation; page text counts only for a link sighted within the same limits.
  const within = (t: string) => `${q.excludeSession ? `AND (${t}.session IS NULL OR ${t}.session != ?)` : ""} ${q.until ? `AND ${t}.at < ?` : ""}`;
  const limits = [...(q.excludeSession ? [q.excludeSession] : []), ...(q.until ? [q.until] : [])];
  for (const mode of ["and", "or"] as const) {
    const match = ftsQuery(words, mode);
    if (!match) continue;
    const rows = store.db
      .query(
        // bm25() only works on the FTS query's own rows, so score them first, then keep each link's best row.
        `WITH m AS MATERIALIZED (SELECT rowid, bm25(sightings_fts, 6.0, 3.0, 1.0) AS score FROM sightings_fts WHERE sightings_fts MATCH ?),
              p AS MATERIALIZED (SELECT rowid, bm25(pages_fts, 6.0, 1.0) AS score FROM pages_fts WHERE pages_fts MATCH ?)
         SELECT key, min(score) AS score, srow AS rowid, about FROM (
           SELECT x.key, m.score, x.rowid AS srow, NULL AS about FROM m JOIN sightings x ON x.rowid = m.rowid WHERE 1 ${within("x")}
           UNION ALL
           SELECT g.key, p.score, NULL, coalesce(g.title || ': ', '') || coalesce(g.text, '') FROM p JOIN pages g ON g.rowid = p.rowid
           WHERE 1 ${within("g")} AND EXISTS (SELECT 1 FROM sightings x WHERE x.key = g.key ${within("x")})
         ) GROUP BY key ORDER BY score LIMIT 400`,
      )
      .all(match, match, ...limits, ...limits, ...limits) as { key: string; score: number; rowid: number | null; about: string | null }[];
    // Everything matching every word ranks above anything matching only some.
    for (const r of rows) if (!candidates.has(r.key)) candidates.set(r.key, { score: -r.score, all: mode === "and", rowid: r.rowid, about: r.about });
    if (candidates.size >= limit * 3) break;
  }
  if (!candidates.size) return [];
  const keys = [...candidates.keys()];
  const { sql, params } = filters(q);
  const links: LinkRow[] = [];
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    links.push(...(store.db.query(`${SELECT_LINK} WHERE l.key IN (${chunk.map(() => "?").join(",")}) AND ${sql}`).all(...chunk, ...params) as LinkRow[]));
  }
  const now = q.until ? Date.parse(q.until) : Date.now();
  const past = q.until && !q.textOnly ? featuresUntil(store, links.map((l) => l.key), q.until) : null;
  const scored = links.map((link) => {
    let score = candidates.get(link.key)!.score;
    if (!q.textOnly) {
      const f = past?.get(link.key) ?? { kept: link.human_sent + link.saved, sessions: link.sessions, last: link.last_at };
      if (f.kept > 0) score *= 1.35;
      score *= 1 + 0.12 * Math.log1p(f.sessions);
      score *= 1 + 0.25 * Math.exp(-(now - Date.parse(f.last)) / (14 * 864e5));
      if (link.noise && f.kept === 0) score *= 0.6;
    }
    return { link, score };
  });
  const all = (l: LinkRow) => (candidates.get(l.key)!.all ? 1 : 0);
  scored.sort((a, b) => all(b.link) - all(a.link) || b.score - a.score || (a.link.last_at < b.link.last_at ? 1 : -1));
  const page = scored.slice(q.offset ?? 0, (q.offset ?? 0) + limit);
  const rowids = page.map((p) => candidates.get(p.link.key)!.rowid).filter((r): r is number => r !== null);
  const sightings = new Map<number, SightingRow>();
  if (rowids.length) {
    const rows = store.db
      .query(
        `SELECT x.rowid, x.key, x.at, x.relation, x.by_json, x.context, x.note, x.session, x.project, ss.title AS session_title
         FROM sightings x LEFT JOIN sessions ss ON ss.id = x.session WHERE x.rowid IN (${rowids.map(() => "?").join(",")})`,
      )
      .all(...rowids) as SightingRow[];
    for (const r of rows) sightings.set(r.rowid, r);
  }
  // A link that matched on page text is explained by its latest sighting, as in the list.
  const latest = latestSightings(store, page.filter((p) => candidates.get(p.link.key)!.rowid === null).map((p) => p.link.key));
  return page.map((p) => {
    const c = candidates.get(p.link.key)!;
    return toHit(p.link, c.rowid === null ? latest.get(p.link.key) : sightings.get(c.rowid), p.score, c.about ?? undefined);
  });
}

/** What was known about each link before a time: whether a person sent or saved it, in how many sessions, and when last. */
function featuresUntil(store: LinksStore, keys: string[], until: string): Map<string, { kept: number; sessions: number; last: string }> {
  const out = new Map<string, { kept: number; sessions: number; last: string }>();
  for (let i = 0; i < keys.length; i += 400) {
    const chunk = keys.slice(i, i + 400);
    const rows = store.db
      .query(
        `SELECT key, sum((by_kind = 'human' AND relation = 'sent') OR relation = 'saved') AS kept, count(DISTINCT session) AS sessions, max(at) AS last
         FROM sightings WHERE key IN (${chunk.map(() => "?").join(",")}) AND at < ? GROUP BY key`,
      )
      .all(...chunk, until) as { key: string; kept: number; sessions: number; last: string }[];
    for (const r of rows) out.set(r.key, r);
  }
  return out;
}

/** A short piece of context around the first query word. */
export function snippet(context: string | undefined, words: string[], radius = 110): string | undefined {
  if (!context) return undefined;
  const lower = context.toLowerCase();
  let at = -1;
  for (const w of words) {
    if (STOP.has(w)) continue;
    at = lower.indexOf(w);
    if (at !== -1) break;
  }
  if (at === -1) return context.length > radius * 2 ? context.slice(0, radius * 2).trimEnd() + " …" : context;
  const start = Math.max(0, at - radius);
  const end = Math.min(context.length, at + radius);
  return (start > 0 ? "… " : "") + context.slice(start, end).trim() + (end < context.length ? " …" : "");
}
