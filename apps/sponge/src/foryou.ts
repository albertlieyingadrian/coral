/**
 * For you: the short list Board's page opens on (RFC 0002, What the person sees).
 *
 * 1. Posted to you: posts for the person from the last 14 days that are not archived, newest
 *    first. Posts from the session selected in OH come first.
 * 2. From you: links the person sent or saved in the last 30 days and has not opened.
 * 3. Keeps coming up: links agents sent the person in three or more sessions within 14 days that
 *    the person has not opened.
 *
 * Board never sees a link opened anywhere else, so for a link "opened" means opened from Board's
 * page (a row in `feedback`, feedback.ts) or marked read. The links are the reading list's: the
 * person's own PRs, CI runs and previews count only when saved on purpose.
 *
 * A post is new until the person looks at For you after it arrived. `unseenPosts` is that rule,
 * for the page's dots and for OH's count (events.ts).
 */
import { LINK_SHARE_SCHEMA, postLinkKey, type PostKind, type PostView } from "./posts.ts";
import { newLinkCard } from "./post-store.ts";
import type { LinksStore } from "./store.ts";
import { canonicalize } from "./url.ts";

export const FOR_YOU = {
  postDays: 14,
  fromYouDays: 30,
  comingUpDays: 14,
  comingUpSessions: 3,
  /** How many of each section the page shows; the rest are counted. */
  posts: 30,
  links: 20,
} as const;

/** What a post can be, as the person sees it: a note is for sessions, and shows in Notes. */
export const FOR_PERSON: PostKind[] = ["link", "page", "file"];

const DAY_MS = 864e5;

export interface ForYouPost extends PostView {
  new: boolean;
}

export interface ForYouLink {
  key: string;
  url: string;
  host: string;
  kind: string;
  own: boolean;
  title: string;
  /** When the person last sent or saved it; for Keeps coming up, when an agent last sent it. */
  at: string;
  /** From you: saved on purpose, rather than sent in a session. */
  saved?: boolean;
  /** From you: the session it was last sent in, and the person's note when they saved it. */
  sessionTitle?: string | null;
  note?: string | null;
  /** Keeps coming up: in how many sessions agents sent it within the window. */
  sessions?: number;
}

export interface Section<T> {
  items: T[];
  /** How many more there are than the page shows. */
  more: number;
}

export interface ForYou {
  posted: Section<ForYouPost>;
  fromYou: Section<ForYouLink>;
  comingUp: Section<ForYouLink>;
  /** How many posts are new, as OH counts them. */
  new: number;
  /** The person's last look at For you. */
  seen: string | null;
  /** The newest post shown: what the page sends back once the person has seen the list. */
  newest: string | null;
}

/**
 * Posts the person has not seen, newest first: posts agents made for the person in the last 14 days,
 * not archived, not opened since their latest version, and newer than the person's last look at
 * For you. A post the person made is never new to them.
 */
export function unseenPosts(store: LinksStore, now: Date): { thread: string; title: string; ohSession: string | null; linkKey: string | null; at: string }[] {
  const since = new Date(now.getTime() - FOR_YOU.postDays * DAY_MS).toISOString();
  const seen = store.forYouSeen();
  return store.db
    .query(
      `SELECT t.thread, coalesce(nullif(t.title, ''), p.title) AS title, p.oh_session AS ohSession, t.last_at AS at,
          ${store.schema >= LINK_SHARE_SCHEMA ? "p.link_key" : "NULL"} AS linkKey
         FROM threads t JOIN posts p ON p.id = t.latest
        WHERE t.kind != 'note' AND t.archived = 0 AND t.last_at > ?
          AND ${newLinkCard(store.schema)}
          AND (t.opened_at IS NULL OR t.opened_at < t.last_at) AND p.by_kind != 'human'
        ORDER BY t.last_at DESC, t.thread DESC`,
    )
    .all(seen && seen > since ? seen : since) as ReturnType<typeof unseenPosts>;
}

/**
 * Links the person opened from Board's page. Opening a link records it once (feedback.ts), and
 * `feedback_opened` (store.ts) holds just those rows.
 */
export const OPENED = "opened(key) AS (SELECT DISTINCT j.value FROM feedback f, json_each(f.keys) j WHERE f.verdict = 'opened' AND f.by_kind = 'human')";

/**
 * From you: links the person sent or saved since a time and has not archived, read or opened, with
 * when they last did, newest first, and how many there are. A link the person's agents count as
 * noise (their own PRs, CI runs, previews) is here only when saved on purpose. `sightings_people`
 * (store.ts) holds the sightings, so this reads only that index.
 */
export const FROM_YOU_SQL = `WITH ${OPENED}
SELECT m.key, m.at, l.url, l.host, l.kind, l.own, coalesce(s.title, l.title) AS title, count(*) OVER () AS total
  FROM (SELECT key, max(at) AS at FROM sightings WHERE at >= ? AND by_kind = 'human' AND relation IN ('sent', 'saved') GROUP BY key) m
  JOIN links l ON l.key = m.key LEFT JOIN link_state s ON s.key = m.key
 WHERE (l.saved > 0 OR l.noise IS NULL) AND s.archived IS NOT 1 AND s.read_at IS NULL AND m.key NOT IN opened
   AND m.key NOT IN (SELECT value FROM json_each(?))
 ORDER BY m.at DESC, m.key LIMIT ?`;

/**
 * Keeps coming up: links agents sent the person in enough sessions since a time, leaving out what
 * subagents sent another agent, noise, and links the person sent or saved themselves within From
 * you's window. Most sessions first. `sightings_agent_sends` and `sightings_people` (store.ts) hold
 * the sightings, so this reads only those indexes.
 */
export const COMING_UP_SQL = `WITH ${OPENED},
  mine(key) AS (SELECT key FROM sightings WHERE at >= ? AND by_kind = 'human' AND relation IN ('sent', 'saved'))
SELECT r.key, r.sessions, r.at, l.url, l.host, l.kind, l.own, coalesce(s.title, l.title) AS title, count(*) OVER () AS total
  FROM (SELECT key, count(DISTINCT session) AS sessions, max(at) AS at FROM sightings
         WHERE at >= ? AND by_kind = 'agent' AND relation = 'sent' AND session IS NOT NULL AND coalesce(json_extract(by_json, '$.subagent'), 0) = 0
         GROUP BY key HAVING count(DISTINCT session) >= ?) r
  JOIN links l ON l.key = r.key LEFT JOIN link_state s ON s.key = r.key
 WHERE l.noise IS NULL AND s.archived IS NOT 1 AND s.read_at IS NULL AND r.key NOT IN mine AND r.key NOT IN opened
   AND r.key NOT IN (SELECT value FROM json_each(?))
 ORDER BY r.sessions DESC, r.at DESC, r.key LIMIT ?`;

interface LinkRow {
  key: string;
  url: string;
  host: string;
  kind: string;
  own: number;
  title: string;
  at: string;
  total: number;
}

export function forYou(store: LinksStore, options: { now: Date; ohSession?: string | null }): ForYou {
  const { now } = options;
  const db = store.db;
  const ago = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString();

  // Posted to you.
  const since = ago(FOR_YOU.postDays);
  const unseen = new Map(unseenPosts(store, now).map((r) => [r.linkKey ?? r.thread, r.at]));
  const base = { kinds: FOR_PERSON, since };
  const first = options.ohSession ? store.posts.list({ ...base, ohSession: options.ohSession, limit: FOR_YOU.posts }) : [];
  const card = (p: PostView) => postLinkKey(p.kind, p.url) ?? p.thread;
  const firstCards = new Set(first.map(card));
  const rest = store.posts.list({ ...base, limit: FOR_YOU.posts + first.length }).filter((p) => !firstCards.has(card(p)));
  const posts = [...first, ...rest].slice(0, FOR_YOU.posts).map((p): ForYouPost => ({ ...p, new: unseen.has(card(p)) }));
  const postsTotal = store.posts.count(base);
  const postedKeys = JSON.stringify(posts.flatMap((p) => {
    const key = p.kind === "link" && p.url ? canonicalize(p.url)?.key : undefined;
    return key ? [key] : [];
  }));

  // From you, each with how the person last sent or saved it.
  const fromYou = db.query(FROM_YOU_SQL).all(ago(FOR_YOU.fromYouDays), postedKeys, FOR_YOU.links) as LinkRow[];
  const last = db.query(
    `SELECT s.relation, s.note, ss.title AS session_title FROM sightings s LEFT JOIN sessions ss ON ss.id = s.session
      WHERE s.key = ? AND s.at = ? AND s.by_kind = 'human' AND s.relation IN ('sent', 'saved') ORDER BY s.relation = 'saved' DESC, s.id DESC LIMIT 1`,
  );
  const fromYouItems = fromYou.map((row): ForYouLink => {
    const s = last.get(row.key, row.at) as { relation: string; note: string | null; session_title: string | null } | null;
    return { ...plain(row), saved: s?.relation === "saved", sessionTitle: s?.session_title ?? null, note: s?.note ?? null };
  });

  // Keeps coming up.
  const comingUp = db
    .query(COMING_UP_SQL)
    .all(ago(FOR_YOU.fromYouDays), ago(FOR_YOU.comingUpDays), FOR_YOU.comingUpSessions, postedKeys, FOR_YOU.links) as (LinkRow & { sessions: number })[];

  return {
    posted: { items: posts, more: Math.max(0, postsTotal - posts.length) },
    fromYou: { items: fromYouItems, more: (fromYou[0]?.total ?? 0) - fromYou.length },
    comingUp: { items: comingUp.map((row): ForYouLink => ({ ...plain(row), sessions: row.sessions })), more: (comingUp[0]?.total ?? 0) - comingUp.length },
    new: unseen.size,
    seen: store.forYouSeen(),
    newest: posts.reduce<string | null>((newest, p) => {
      const at = unseen.get(card(p)) ?? p.at;
      return newest === null || at > newest ? at : newest;
    }, null),
  };
}

function plain(l: LinkRow): ForYouLink {
  return { key: l.key, url: l.url, host: l.host, kind: l.kind, own: !!l.own, title: l.title, at: l.at };
}

/**
 * Where notes can go, for the page's note form: the places posts and notes were made, most recent
 * first, and the place of the selected OH session's latest post.
 */
export function places(store: LinksStore, ohSession?: string | null): { places: { scope: string; place: string }[]; current: string | null } {
  const rows = store.db
    .query(
      // With max() in the list, SQLite takes the place from each scope's latest thread.
      `SELECT t.scope, coalesce(p.place, t.scope) AS place, max(t.last_at) AS last FROM threads t JOIN posts p ON p.id = t.latest
        WHERE t.scope IS NOT NULL GROUP BY t.scope ORDER BY last DESC, t.scope LIMIT 40`,
    )
    .all()
    .map((r) => ({ scope: (r as { scope: string }).scope, place: (r as { place: string }).place }));
  const current = ohSession
    ? ((store.db.query("SELECT scope FROM posts WHERE oh_session = ? AND scope IS NOT NULL ORDER BY at DESC LIMIT 1").get(ohSession) as { scope: string } | null)?.scope ?? null)
    : null;
  return { places: rows, current };
}
