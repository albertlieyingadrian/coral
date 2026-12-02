/**
 * What agents and people say about Board, and how the trial is going.
 *
 * Every search and list run through `oh-board` gets a short id and is kept with the results it
 * showed. Afterwards the agent says which result was what it needed, or that none was and where
 * the answer turned out to be. A person opening a result in the panel counts the same way. From
 * that come:
 * - the trial's numbers (finds, misses, store size), counted rather than remembered;
 * - each miss sorted into "Board did not have it yet" (what it reads, or how long it keeps
 *   things) or "Board had it but did not show it" (search), placed when the feedback arrives so
 *   later pruning cannot change the answer;
 * - judged searches to replay against a ranking change before it ships (scripts/eval-feedback.ts).
 *
 * The ranking does not learn from feedback during the trial, so the trial measures one system.
 * Searches nobody judged leave with the research window (LinksStore.prune); judged searches and
 * all feedback stay.
 */
import { createHash, randomInt } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { scrubText } from "./scrub.ts";
import { search, type Query } from "./search.ts";
import type { LinksStore } from "./store.ts";
import type { PrincipalKind } from "./types.ts";
import { canonicalize } from "./url.ts";

/** What the trial must show to keep the panel (docs/rfc/0001-sponge.md, "Trial"). */
export const TRIAL = { days: 14, finds: 5, maxBytes: 60e6 } as const;

export type SearchCommand = "search" | "recent" | "page";
export type Verdict = "helped" | "missed" | "opened" | "note";

export interface Who {
  kind: PrincipalKind;
  /** `claude-code`, `codex`, `panel`, `oh-board`. */
  app?: string;
  session?: string;
}

/** The parts of a query that decide what a search shows. */
export type Filters = Pick<Query, "view" | "by" | "kinds" | "host" | "since">;

export interface SearchRecord {
  id: string;
  at: string;
  by: Who;
  command: SearchCommand;
  query: string;
  filters: Filters;
  /** Link keys in the order shown: result N is `results[N - 1]`. */
  results: string[];
}

interface SearchRow {
  id: string;
  at: string;
  by_kind: PrincipalKind;
  app: string | null;
  session: string | null;
  command: SearchCommand;
  query: string;
  filters: string;
  results: string;
}

interface FeedbackRow {
  id: string;
  at: string;
  search: string | null;
  verdict: Verdict;
  keys: string;
  noise: string;
  found: string | null;
  found_key: string | null;
  found_seen: string | null;
  found_rank: number | null;
  note: string | null;
  by_kind: PrincipalKind;
  app: string | null;
  session: string | null;
}

/** Results kept per search; more than any command shows. */
const MAX_RESULTS = 100;
/** How deep a miss is looked for when the search runs again. */
const RANK_DEPTH = 200;
/** No 0, 1, i, l or o, so an id reads back and types without mistakes. */
const ID_CHARS = "23456789abcdefghjkmnpqrstuvwxyz";
export const SEARCH_ID = /^s[2-9a-hjkmnp-z]{6}$/;

function shortId(prefix: string): string {
  let id = prefix;
  // randomInt, not a random byte modulo 31, so every character is equally likely.
  for (let i = 0; i < 6; i++) id += ID_CHARS[randomInt(ID_CHARS.length)];
  return id;
}

function compact(filters: Filters): Filters {
  return Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length))) as Filters;
}

function fromRow(r: SearchRow): SearchRecord {
  return {
    id: r.id, at: r.at, by: { kind: r.by_kind, app: r.app ?? undefined, session: r.session ?? undefined },
    command: r.command, query: r.query, filters: JSON.parse(r.filters), results: JSON.parse(r.results),
  };
}

/** A search was given an id where it ran, and the store already holds a different search under it. */
export class SearchIdTakenError extends Error {
  constructor() {
    super("Another search has that id.");
  }
}

/** A new id for a search, for a caller that has to name the search before the store can record it. */
export function newSearchId(): string {
  return shortId("s");
}

/**
 * Keep a search with what it showed, and return the id to give feedback with. `id` is for a
 * search that was already given its id where it ran (records.ts); recording it again changes nothing.
 */
export function recordSearch(
  store: LinksStore,
  input: { by: Who; command: SearchCommand; query: string; filters: Filters; results: string[]; at?: string; id?: string },
): string {
  const at = input.at ?? store.now().toISOString();
  const insert = store.db.query(
    "INSERT OR IGNORE INTO searches (id, at, by_kind, app, session, command, query, filters, results) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const row = [
    at, input.by.kind, input.by.app ?? null, input.by.session ?? null, input.command, scrubText(input.query.trim()).slice(0, 500),
    JSON.stringify(compact(input.filters)), JSON.stringify(input.results.slice(0, MAX_RESULTS)),
  ] as const;
  if (input.id !== undefined) {
    if (!SEARCH_ID.test(input.id)) throw new Error("Not a search id.");
    if (insert.run(input.id, ...row).changes) return input.id;
    const before = getSearch(store, input.id);
    if (before && before.at === at && before.query === row[5]) return input.id;
    throw new SearchIdTakenError();
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = shortId("s");
    if (insert.run(id, ...row).changes) return id;
  }
  throw new Error("Could not record the search.");
}

export function getSearch(store: LinksStore, id: string): SearchRecord | null {
  const r = store.db.query("SELECT * FROM searches WHERE id = ?").get(id.trim().toLowerCase()) as SearchRow | null;
  return r ? fromRow(r) : null;
}

/**
 * Where a search would have shown a link: its place among the results, or, when it was not among
 * them, where the same search ranks it as of the search's time. Null when it does not come up at all.
 */
export function rankAsOf(store: LinksStore, s: SearchRecord, key: string): number | null {
  const shown = s.results.indexOf(key);
  if (shown >= 0) return shown + 1;
  if (s.command === "recent" || !s.query.trim()) return null;
  const hits = search(store, { ...s.filters, text: s.query, until: s.at, limit: RANK_DEPTH });
  const i = hits.findIndex((h) => h.link.key === key);
  return i < 0 ? null : i + 1;
}

export interface FeedbackInput {
  /** The search it is about; none for a note about Board itself or a link opened from a list. */
  search?: string;
  verdict: Verdict;
  /** Links that were what was needed (`helped`) or that a person opened (`opened`). */
  keys?: string[];
  /** Links that should not have come up. */
  noise?: string[];
  /** Where the answer turned out to be, after a miss. */
  found?: string;
  note?: string;
  by: Who;
  at?: string;
}

/**
 * Record feedback. The same words from the same caller about the same search are one piece of
 * feedback, so running the command twice counts once.
 */
export function recordFeedback(store: LinksStore, f: FeedbackInput): { id: string; added: boolean; where?: MissWhere; rank: number | null } {
  const found = f.found ? canonicalize(f.found.trim()) : null;
  if (f.found && !found) throw new Error(`Not a web address: ${f.found}`);
  const note = f.note?.trim() ? scrubText(f.note.trim()).slice(0, 2000) : null;
  const keys = JSON.stringify([...new Set(f.keys ?? [])]);
  const noise = JSON.stringify([...new Set(f.noise ?? [])]);
  const by = [f.by.kind, f.by.app ?? null, f.by.session ?? null] as const;
  const id = "f" + createHash("sha256").update(JSON.stringify([f.search ?? null, f.verdict, keys, noise, found?.url ?? null, note, ...by])).digest("hex").slice(0, 16);
  const before = store.db.query("SELECT * FROM feedback WHERE id = ?").get(id) as FeedbackRow | null;
  if (before) return { id, added: false, where: found ? whereOf(before) : undefined, rank: before.found_rank };

  // Was the answer in Board when the search ran, and where would the search have put it?
  let seen: string | null = null;
  let rank: number | null = null;
  const s = f.search ? getSearch(store, f.search) : null;
  if (found && s) {
    seen = (store.db.query("SELECT min(at) AS at FROM sightings WHERE key = ? AND at < ?").get(found.key, s.at) as { at: string | null }).at;
    rank = seen ? rankAsOf(store, s, found.key) : null;
  }
  const result = store.db
    .query(
      `INSERT OR IGNORE INTO feedback (id, at, search, verdict, keys, noise, found, found_key, found_seen, found_rank, note, by_kind, app, session)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, f.at ?? store.now().toISOString(), f.search ?? null, f.verdict, keys, noise, found?.url ?? null, found?.key ?? null, seen, rank, note, ...by);
  const where: MissWhere | undefined = !found ? undefined : !s ? "unknown" : seen ? "in Sponge" : "not in Sponge yet";
  return { id, added: result.changes > 0, where, rank };
}

// ---- the report ----

export type MissWhere = "not in Sponge yet" | "in Sponge" | "unknown";

export interface Miss {
  at: string;
  by: string;
  command: SearchCommand;
  query: string;
  found: string | null;
  /** `not in Board yet`: Board first saw the answer after the search. `in Board`: it was there. */
  where: MissWhere;
  /** For an answer that was in Board: where the search put it, or null when it did not come up at all. */
  rank: number | null;
  note: string | null;
}

export interface Report {
  from: string;
  to: string;
  trial: { start: string; day: number; days: number } | null;
  agents: {
    searches: number;
    sessions: number;
    /** Searches an agent said something about. */
    judged: number;
    helped: number;
    /** Of those, how many had what was needed as the first result. */
    helpedFirst: number;
    missed: number;
    notInSponge: number;
    inSponge: number;
  };
  people: {
    /** Searches a person ran at a terminal, and panel searches they opened a result from. */
    searches: number;
    helped: number;
    missed: number;
    /** Links opened from the page. */
    opened: number;
    /** Panel searches a result was opened from. */
    openedFromSearch: number;
    /** Links opened from a list, without searching. */
    openedFromList: number;
    saved: number;
  };
  /** Searches that found what was needed: an agent or a person said so, or a person opened a result. */
  finds: number;
  bytes: number | null;
  /** Newest first. */
  misses: Miss[];
  notes: { at: string; by: string; note: string }[];
  noise: { site: string; count: number }[];
  posts: PostsReport;
}

/** What sessions posted for the person and each other, and what came of it (posts.ts). */
export interface PostsReport {
  /** Posts for the person: links, pages and files, each version counted. */
  made: number;
  /** Sessions that posted for the person. */
  sessions: number;
  /** Notes sessions left for each other. */
  notes: number;
  /**
   * Of the posts old enough to tell (posted 7 days ago or more, or opened already), how many the
   * person opened within 7 days. The open rate is opened / settled.
   */
  settled: number;
  opened: number;
  /** Posted less than 7 days ago and not opened yet. */
  tooNew: number;
  /** Seven-day weeks back from now, newest first. */
  weeks: { from: string; made: number; settled: number; opened: number }[];
  briefs: number;
  briefSessions: number;
  /** A session showed or copied a post another session made. */
  crossReads: number;
  /** A session asked OH to show a post in a tab. */
  asked: number;
  /** Posts' files on this device, against the limit. */
  fileBytes: number;
  fileLimit: number;
}

const WEEK = 7 * 864e5;

function postsReport(store: LinksStore, from: string, now: Date): PostsReport {
  const empty: PostsReport = { made: 0, sessions: 0, notes: 0, settled: 0, opened: 0, tooNew: 0, weeks: [], briefs: 0, briefSessions: 0, crossReads: 0, asked: 0, fileBytes: 0, fileLimit: store.retention.filesMB * 1e6 };
  if (!store.posts.available) return empty;
  const posts = store.db.query("SELECT id, thread, kind, at, session FROM posts WHERE at >= ? ORDER BY at").all(from) as { id: string; thread: string; kind: string; at: string; session: string | null }[];
  const forPerson = posts.filter((p) => p.kind !== "note");
  const opens = new Map<string, number[]>();
  for (const m of store.db.query("SELECT key, value FROM marks WHERE field = 'opened' AND key IN (SELECT 'post:' || thread FROM posts WHERE at >= ?)").all(from) as { key: string; value: string }[]) {
    const thread = m.key.slice("post:".length);
    const list = opens.get(thread) ?? [];
    list.push(Date.parse(JSON.parse(m.value)));
    opens.set(thread, list);
  }
  const weeks = new Map<number, { from: string; made: number; settled: number; opened: number }>();
  let settled = 0;
  let opened = 0;
  for (const p of forPerson) {
    const at = Date.parse(p.at);
    const seen = (opens.get(p.thread) ?? []).some((t) => t >= at && t <= at + WEEK);
    const done = seen || at <= now.getTime() - WEEK;
    if (done) settled++;
    if (seen) opened++;
    const i = Math.floor((now.getTime() - at) / WEEK);
    const w = weeks.get(i) ?? { from: new Date(now.getTime() - (i + 1) * WEEK).toISOString(), made: 0, settled: 0, opened: 0 };
    w.made++;
    if (done) w.settled++;
    if (seen) w.opened++;
    weeks.set(i, w);
  }
  const briefs = store.db.query("SELECT session FROM uses WHERE what = 'brief' AND at >= ?").all(from) as { session: string | null }[];
  const crossReads = (
    store.db
      .query(
        `SELECT count(*) AS n FROM uses u WHERE u.what IN ('show', 'copy') AND u.at >= ? AND u.post IS NOT NULL
           AND EXISTS (SELECT 1 FROM posts p WHERE p.thread = u.post AND p.session IS NOT NULL AND p.session IS NOT coalesce(u.session, ''))`,
      )
      .get(from) as { n: number }
  ).n;
  const asked = (store.db.query("SELECT count(*) AS n FROM uses WHERE what IN ('open', 'panel-open') AND at >= ?").get(from) as { n: number }).n;
  return {
    ...empty,
    made: forPerson.length,
    sessions: new Set(forPerson.map((p) => p.session).filter(Boolean)).size,
    notes: posts.length - forPerson.length,
    settled,
    opened,
    tooNew: forPerson.length - settled,
    weeks: [...weeks.entries()].sort((a, b) => a[0] - b[0]).map(([, w]) => w),
    briefs: briefs.length,
    briefSessions: new Set(briefs.map((b) => b.session).filter(Boolean)).size,
    crossReads,
    asked,
    fileBytes: store.posts.stats().fileBytes,
  };
}

const APPS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

function who(kind: PrincipalKind, app: string | null): string {
  if (kind === "human") return app === "panel" ? "you, in the panel" : "you";
  return (app && APPS[app]) ?? app ?? "an agent";
}

function siteOf(store: LinksStore, key: string): string {
  const link = store.link(key);
  if (link) return link.host;
  try {
    return new URL(key).host.replace(/^www\./, "");
  } catch {
    return key;
  }
}

function storeBytes(store: LinksStore): number | null {
  const path = store.db.filename;
  if (!path || path === ":memory:" || !existsSync(path)) return null;
  return statSync(path).size + (existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0);
}

function whereOf(f: FeedbackRow): MissWhere {
  if (!f.found_key) return "unknown";
  return f.found_seen ? "in Sponge" : "not in Sponge yet";
}

export interface ReportOptions {
  /** ISO time to count from. */
  since: string;
  /** ISO date the trial started, when one is running. */
  trialStart?: string;
  now?: Date;
}

export function report(store: LinksStore, options: ReportOptions): Report {
  const now = options.now ?? store.now();
  const from = options.since;
  const searches = (store.db.query("SELECT * FROM searches WHERE at >= ? ORDER BY at").all(from) as SearchRow[]).map(fromRow);
  const byId = new Map(searches.map((s) => [s.id, s]));
  const feedback = store.db.query("SELECT * FROM feedback WHERE at >= ? ORDER BY at").all(from) as FeedbackRow[];

  const helped = new Set<string>();
  const opened = new Set<string>();
  const judged = new Set<string>();
  const missed = new Map<string, FeedbackRow>();
  let openedFromList = 0;
  let opens = 0;
  for (const f of feedback) {
    const s = f.search ? byId.get(f.search) : undefined;
    if (f.verdict === "opened") {
      opens++;
      s ? opened.add(s.id) : openedFromList++;
    }
    if (!s) continue;
    if (f.verdict === "helped" || f.verdict === "missed" || f.verdict === "note") judged.add(s.id);
    if (f.verdict === "helped") helped.add(s.id);
    if (f.verdict === "missed") {
      const before = missed.get(s.id);
      if (!before || (f.found && !before.found)) missed.set(s.id, f);
    }
  }
  // A search that found what was needed in the end is a find, not a miss.
  for (const id of [...helped, ...opened]) missed.delete(id);

  const isAgent = (id: string) => byId.get(id)!.by.kind === "agent";
  const helpedFirst = [...helped].filter((id) => {
    const first = byId.get(id)!.results[0];
    return first !== undefined && feedback.some((f) => f.search === id && f.verdict === "helped" && (JSON.parse(f.keys) as string[]).includes(first));
  });
  const misses: Miss[] = [...missed.entries()]
    .map(([id, f]) => {
      const s = byId.get(id)!;
      return { at: s.at, by: who(s.by.kind, s.by.app ?? null), command: s.command, query: s.query, found: f.found, where: whereOf(f), rank: f.found_rank, note: f.note };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  const agentMisses = [...missed.keys()].filter(isAgent).map((id) => whereOf(missed.get(id)!));

  const agentSearches = searches.filter((s) => s.by.kind === "agent");
  const noise = new Map<string, number>();
  for (const f of feedback)
    for (const key of JSON.parse(f.noise) as string[]) {
      const site = siteOf(store, key);
      noise.set(site, (noise.get(site) ?? 0) + 1);
    }
  const start = options.trialStart;
  const day = start && DATE.test(start) ? trialDay(start, now) : 0;

  return {
    from,
    to: now.toISOString(),
    trial: start && day >= 1 ? { start, day, days: TRIAL.days } : null,
    agents: {
      searches: agentSearches.length,
      sessions: new Set(agentSearches.map((s) => s.by.session ?? `${s.by.app}:${s.at.slice(0, 10)}`)).size,
      judged: [...judged].filter(isAgent).length,
      helped: [...helped].filter(isAgent).length,
      helpedFirst: helpedFirst.filter(isAgent).length,
      missed: agentMisses.length,
      notInSponge: agentMisses.filter((w) => w === "not in Sponge yet").length,
      inSponge: agentMisses.filter((w) => w === "in Sponge").length,
    },
    people: {
      searches: searches.filter((s) => s.by.kind === "human").length,
      helped: [...helped].filter((id) => !isAgent(id)).length,
      missed: [...missed.keys()].filter((id) => !isAgent(id)).length,
      opened: opens,
      openedFromSearch: opened.size,
      openedFromList,
      saved: (store.db.query("SELECT count(*) AS n FROM sightings WHERE relation = 'saved' AND by_kind = 'human' AND at >= ?").get(from) as { n: number }).n,
    },
    finds: new Set([...helped, ...opened]).size,
    bytes: storeBytes(store),
    misses: misses.slice(0, 10),
    notes: feedback
      .filter((f) => f.note && f.verdict !== "missed")
      .reverse()
      .slice(0, 10)
      .map((f) => ({ at: f.at, by: who(f.by_kind, f.app), note: f.note! })),
    noise: [...noise.entries()].map(([site, count]) => ({ site, count })).sort((a, b) => b.count - a.count).slice(0, 8),
    posts: postsReport(store, from, now),
  };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A date such as 2026-11-30 as midnight here: a trial starts on the person's calendar, not UTC's. */
export function localMidnight(date: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y!, m! - 1, d!);
}

/** The date here, as YYYY-MM-DD. */
export function localDate(when = new Date()): string {
  return `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-${String(when.getDate()).padStart(2, "0")}`;
}

/** Which day of a trial `now` falls on, the start date being day 1, in calendar days here. */
export function trialDay(start: string, now: Date): number {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Rounded, because a day with a clock change is 23 or 25 hours long.
  return Math.round((today.getTime() - localMidnight(start).getTime()) / 864e5) + 1;
}

const dateText = (value: string) =>
  (DATE.test(value) ? localMidnight(value) : new Date(value)).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
const times = (n: number) => (n === 1 ? "once" : `${n} times`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const was = (n: number) => `${n} ${n === 1 ? "was" : "were"}`;
const wasnt = (n: number) => `${n} ${n === 1 ? "wasn't" : "weren't"}`;

/** The report as text, for `oh-board report`. */
export function formatReport(r: Report): string {
  const out: string[] = [];
  out.push(r.trial ? `Board since ${dateText(r.trial.start)}: day ${r.trial.day} of the ${r.trial.days}-day trial.` : `Board since ${dateText(r.from)}.`);
  out.push("");
  const a = r.agents;
  if (!a.searches) out.push("No agent has searched Board yet.");
  else {
    out.push(`Agents searched ${times(a.searches)} in ${plural(a.sessions, "session")} and said how ${a.judged} of those went.`);
    if (a.helped) out.push(`- ${a.helped} found what they needed${a.helpedFirst ? `, ${a.helpedFirst} as the first result` : ""}.`);
    if (a.missed) {
      const unknown = a.missed - a.notInSponge - a.inSponge;
      const parts = [a.notInSponge && `${wasnt(a.notInSponge)} in Board yet`, a.inSponge && `${was(a.inSponge)} in Board but not shown first`, unknown && `${unknown} didn't say where the answer was`].filter(Boolean);
      out.push(`- ${a.missed} didn't${parts.length ? `: ${parts.join(", ")}` : ""}.`);
    }
  }
  const p = r.people;
  const yours = [
    p.openedFromSearch && `opened a result after ${plural(p.openedFromSearch, "search", "searches")} in the panel`,
    p.openedFromList && `opened ${plural(p.openedFromList, "link")} from the lists without searching`,
    (p.helped || p.missed) && `said ${p.helped} of your terminal searches helped and ${p.missed} didn't`,
    p.saved && `saved ${plural(p.saved, "link")}`,
  ].filter(Boolean);
  if (yours.length) out.push(`You ${yours.join(", ")}.`);
  out.push("");
  const size = r.bytes === null ? "" : ` Store: ${mb(r.bytes)} of ${mb(TRIAL.maxBytes)}.`;
  out.push(`Finds: ${r.finds} (the trial needs ${TRIAL.finds}).${size}`);
  const po = r.posts;
  out.push("");
  if (!po.made && !po.notes && !po.briefs) out.push("No session has posted, left a note or run a brief yet.");
  else {
    const rate = po.settled ? ` You opened ${po.opened} of the ${po.settled} old enough to tell (${Math.round((100 * po.opened) / po.settled)}%)${po.tooNew ? `; ${po.tooNew} ${po.tooNew === 1 ? "is" : "are"} too new` : ""}.` : po.made ? ` All ${po.made === 1 ? "of it is" : "are"} too new to tell whether you opened ${po.made === 1 ? "it" : "them"} within a week.` : "";
    out.push(`Posts: ${po.made} for you from ${plural(po.sessions, "session")}, and ${plural(po.notes, "note")} for other sessions.${rate}`);
    if (po.weeks.length > 1)
      for (const w of po.weeks) out.push(`- week from ${dateText(w.from)}: ${plural(w.made, "post")}${w.settled ? `, ${w.opened} of ${w.settled} opened within a week` : ""}`);
    out.push(
      `Briefs: ${po.briefs} in ${plural(po.briefSessions, "session")}. ${po.crossReads ? `Sessions read another session's post ${times(po.crossReads)}.` : "No session has read another session's post yet."}`,
    );
    if (po.asked) out.push(`Sessions asked OH to show a post ${times(po.asked)}.`);
  }
  if (po.fileBytes) out.push(`Posts' files: ${mb(po.fileBytes)} of ${mb(po.fileLimit)}.`);
  if (r.misses.length) {
    out.push("", "Misses, newest first:");
    for (const m of r.misses) {
      const place = m.where === "in Sponge" ? (m.rank ? `in Board, ranked ${m.rank}` : "in Board, but this search doesn't bring it up") : m.where.replace("Sponge", "Board");
      out.push(`- ${dateText(m.at)}, ${m.by}: ${m.command === "recent" ? "recent" : `“${m.query}”`}${m.found ? ` → ${m.found} (${place})` : ""}`);
      if (m.note) out.push(`  “${m.note}”`);
    }
  }
  if (r.notes.length) {
    out.push("", "Notes:");
    for (const n of r.notes) out.push(`- ${dateText(n.at)}, ${n.by}: “${n.note}”`);
  }
  if (r.noise.length) out.push("", `Flagged as noise: ${r.noise.map((n) => `${n.site} ×${n.count}`).join(", ")}`);
  return out.join("\n");
}
