/**
 * Records: what the `oh-board` command changes in the store.
 *
 * Every change the command makes is one record, and one function applies it. A session that may
 * write the store applies its record at once. A session that may not (an agent's sandbox) leaves
 * the same record in the drop folder (`@hraness/coral/drop`), and the next program that can write
 * the store takes it in. Either way the record passes the same checks.
 *
 * A record carries its own id and the time it was made. Applying one twice changes nothing, and a
 * mark takes its place by when it was made, so what the person did afterwards still wins.
 *
 * Two builds of Board can be installed at once. A build leaves a record it does not know (a
 * newer format, or a kind added later) for a newer build to take in, and never removes it.
 */
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { BadRecordError, RECORD_ID, RecordGoneError, dropFolders, dropKey, pendingRecords, sweepDrop } from "@hraness/coral/drop";
import { stampAt } from "@hraness/coral/hlc";
import { isAccessError } from "@hraness/coral/sqlite";
import { SEARCH_ID, SearchIdTakenError, recordFeedback, recordSearch, type Filters, type Verdict, type Who } from "./feedback.ts";
import { LIMITS, POST_KINDS, POST_MARK_FIELDS, THREAD_ID, type PostFile, type PostInput, type PostKind, type PostMarkField } from "./posts.ts";
import { VIEWS, type View } from "./search.ts";
import { MARK_FIELDS, type LinksStore, type MarkField } from "./store.ts";
import type { Principal, PrincipalKind, Sighting } from "./types.ts";

/** The record format this build writes, and the newest it reads. */
export const RECORD_FORMAT = 1;

interface Envelope {
  v: typeof RECORD_FORMAT;
  /** Sixteen hex characters, made where the command ran. */
  id: string;
  /** ISO time the command ran. */
  at: string;
  by: Principal;
  /** The agent session the command ran in. */
  session?: string;
  /** The folder the command ran in. */
  project?: string;
}

/** `oh-board add`. */
export interface SaveRecord extends Envelope {
  kind: "save";
  /** The address with any credential already replaced: a record never holds one. */
  url: string;
  /** A credential was replaced in the address. */
  secret?: boolean;
  note?: string;
  title?: string;
}

/** `oh-board archive`, `unarchive` and `rename`. */
export interface MarkRecord extends Envelope {
  kind: "mark";
  key: string;
  field: MarkField;
  value: unknown;
}

/** A `search` or `recent` that ran where the store could not be written. */
export interface SearchedRecord extends Envelope {
  kind: "search";
  /** The id the command printed, which feedback names. */
  search: string;
  command: "search" | "recent";
  query: string;
  filters: Filters;
  results: string[];
}

/** `oh-board feedback`. */
export interface FeedbackRecord extends Envelope {
  kind: "feedback";
  search?: string;
  verdict: Exclude<Verdict, "opened">;
  keys: string[];
  noise: string[];
  found?: string;
  note?: string;
}

/** `oh-board post` and `note`. The post's own fields sit apart from the record's. */
export interface PostRecord extends Envelope {
  kind: "post";
  post: Omit<PostInput, "id" | "at" | "by" | "session">;
}

/** `oh-board archive`, `unarchive`, `rename`, `pin` and `unpin` on a post, and opening one. */
export interface PostMarkRecord extends Envelope {
  kind: "post-mark";
  thread: string;
  field: PostMarkField;
  value: unknown;
}

/** A session read posts: `brief`, `show` or `copy`. Counted in the report. */
export interface UseRecord extends Envelope {
  kind: "use";
  what: "brief" | "show" | "copy";
  scope?: string | null;
  /** The thread that was shown or copied. */
  post?: string;
  /** How many notes and posts a brief printed. */
  shown?: number;
}

/**
 * `oh-board open` and `close`: a session asks OH to show a post, or to close its tab. OH reads the
 * ask from `oh-board serve --json` (events.ts) and decides whether to act on it.
 */
export interface TabRecord extends Envelope {
  kind: "open" | "close";
  thread: string;
  /** The OH session that asked. */
  ohSession?: string;
}

const PANEL_ACTIONS = ["show", "hide", "focus", "open", "close"] as const;
export type PanelAction = (typeof PANEL_ACTIONS)[number];

export function isPanelAction(value: unknown): value is PanelAction {
  return (PANEL_ACTIONS as readonly unknown[]).includes(value);
}

/** A request for the drawer or one of its tabs, scoped to the OH session making it. */
export interface PanelRecord extends Envelope {
  kind: "panel";
  action: PanelAction;
  ohSession: string;
  thread?: string;
}

export type SpongeRecord = SaveRecord | MarkRecord | SearchedRecord | FeedbackRecord | PostRecord | PostMarkRecord | UseRecord | TabRecord | PanelRecord;

/** The fields every record starts with, for a command running now. */
export function newEnvelope(by: Principal, session: string | undefined, project: string | undefined, now: Date = new Date()): Envelope {
  return { v: RECORD_FORMAT, id: randomBytes(8).toString("hex"), at: now.toISOString(), by, session, project };
}

/** The drop folders for a store, or the one `OH_SPONGE_DROP` names (tests and demos). */
export function spongeDropFolders(storePath: string, env: Record<string, string | undefined> = process.env): string[] {
  const override = env.OH_BOARD_DROP ?? env.OH_SPONGE_DROP;
  if (override) return [resolve(override)];
  return dropFolders("oh-sponge", dropKey(resolve(storePath)));
}

// ---- checking ----

/** A record made by a newer build: not for this one to take in or remove. */
export class NewerRecordError extends Error {
  constructor() {
    super("The record was made by a newer version of Board.");
  }
}

/** A record made more than this long ago is stale. macOS clears the temporary folder sooner. */
const OLDEST_MS = 7 * 864e5;
/** How far ahead of this Mac's clock a record's time may be. */
const AHEAD_MS = 5 * 60_000;
const KINDS: readonly PrincipalKind[] = ["human", "agent", "automation"];

const bad = (why: string): never => {
  throw new BadRecordError(why);
};

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== "string") return bad(`${name} is not text`);
  if (value.length > max) return bad(`${name} is too long`);
  return value;
}

function optionalText(value: unknown, name: string, max: number): string | undefined {
  return value === undefined || value === null ? undefined : text(value, name, max);
}

function textList(value: unknown, name: string, maxItems: number, max: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > maxItems) return bad(`${name} is not a short list`);
  return value.map((v) => text(v, name, max));
}

/** An app, a provider or how something arrived: lower-case words joined by dashes, as `caller` writes them. */
const WORD = /^[a-z][a-z0-9-]{0,39}$/;
/** A model's id, such as claude-opus-5-5 or gpt-5.1-codex. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;

function word(value: unknown, name: string, re: RegExp): string | undefined {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && re.test(value) ? value : bad(`bad ${name}`);
}

/** Who made a record. Only identifiers, so no record can name its author in words that read as someone else. */
function principal(value: unknown): Principal {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || !(KINDS as readonly unknown[]).includes(v.kind)) return bad("no author");
  return {
    kind: v.kind as PrincipalKind,
    provider: word(v.provider, "provider", WORD),
    model: word(v.model, "model", MODEL),
    app: word(v.app, "app", WORD),
    subagent: v.subagent === true ? true : undefined,
    via: word(v.via, "via", WORD),
  };
}

function fileList(value: unknown): PostFile[] {
  if (!Array.isArray(value) || value.length > LIMITS.files) return bad("files is not a short list");
  return value.map((f) => {
    const v = f as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || !Number.isSafeInteger(v.bytes) || (v.bytes as number) < 0 || typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256))
      return bad("bad file list");
    return { path: text(v.path, "file path", 240), bytes: v.bytes as number, sha256: v.sha256 };
  });
}

function scopeOf(value: unknown): string | null {
  if (value === null) return null;
  if (value === undefined) return bad("no scope");
  return text(value, "scope", 2000);
}

function filters(value: unknown): Filters {
  const v = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return {
    view: typeof v.view === "string" && (VIEWS as readonly string[]).includes(v.view) ? (v.view as View) : undefined,
    by: (KINDS as readonly unknown[]).includes(v.by) ? (v.by as PrincipalKind) : undefined,
    kinds: Array.isArray(v.kinds) ? v.kinds.filter((k): k is string => typeof k === "string" && k.length <= 40).slice(0, 20) : undefined,
    host: typeof v.host === "string" && v.host.length <= 255 ? v.host : undefined,
    since: typeof v.since === "string" && !Number.isNaN(Date.parse(v.since)) ? v.since : undefined,
  };
}

/**
 * Check a record from anywhere and return it with only the fields a record has. Throws
 * BadRecordError for one that can never be accepted and NewerRecordError for one a newer build made.
 */
export function parseRecord(value: unknown, now: Date = new Date()): SpongeRecord {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return bad("not a record");
  if (typeof v.v !== "number" || !Number.isInteger(v.v) || v.v < 1) return bad("no format");
  if (v.v > RECORD_FORMAT) throw new NewerRecordError();
  const id = text(v.id, "id", 16);
  if (!RECORD_ID.test(id)) return bad("bad id");
  const at = text(v.at, "time", 40);
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return bad("bad time");
  if (ms > now.getTime() + AHEAD_MS) return bad("made in the future");
  if (ms < now.getTime() - OLDEST_MS) return bad("too old");
  const envelope: Envelope = {
    v: RECORD_FORMAT,
    id,
    at: new Date(ms).toISOString(),
    by: principal(v.by),
    session: optionalText(v.session, "session", 200),
    project: optionalText(v.project, "project", 2000),
  };
  switch (v.kind) {
    case "save":
      return {
        ...envelope, kind: "save", url: text(v.url, "address", 8000), secret: v.secret === true ? true : undefined,
        note: optionalText(v.note, "note", 8000), title: optionalText(v.title, "title", 2000),
      };
    case "mark": {
      const field = v.field as MarkField;
      if (!(MARK_FIELDS as readonly unknown[]).includes(field)) return bad("unknown mark");
      const given = v.value ?? null;
      if (field === "archived" && typeof given !== "boolean") return bad("archived is not true or false");
      if (field === "title" && given !== null) text(given, "title", 2000);
      if (field === "read" && given !== null && Number.isNaN(Date.parse(text(given, "read", 40)))) return bad("read is not a time");
      return { ...envelope, kind: "mark", key: text(v.key, "link", 8000), field, value: given };
    }
    case "search": {
      const search = text(v.search, "search id", 8);
      if (!SEARCH_ID.test(search)) return bad("bad search id");
      if (v.command !== "search" && v.command !== "recent") return bad("unknown command");
      return { ...envelope, kind: "search", search, command: v.command, query: text(v.query, "query", 4000), filters: filters(v.filters), results: textList(v.results, "results", 200, 8000) };
    }
    case "feedback": {
      const search = optionalText(v.search, "search id", 8);
      if (search !== undefined && !SEARCH_ID.test(search)) return bad("bad search id");
      if (v.verdict !== "helped" && v.verdict !== "missed" && v.verdict !== "note") return bad("unknown verdict");
      return {
        ...envelope, kind: "feedback", search, verdict: v.verdict,
        keys: textList(v.keys, "results", 200, 8000), noise: textList(v.noise, "noise", 200, 8000),
        found: optionalText(v.found, "address", 8000), note: optionalText(v.note, "note", 8000),
      };
    }
    case "post": {
      const q = v.post as Record<string, unknown> | null;
      if (!q || typeof q !== "object") return bad("no post");
      if (!(POST_KINDS as readonly unknown[]).includes(q.kind)) return bad("unknown post kind");
      return {
        ...envelope, kind: "post",
        post: {
          kind: q.kind as PostKind, title: text(q.title, "title", 400), why: optionalText(q.why, "why", 2000), url: optionalText(q.url, "address", 8000),
          body: optionalText(q.body, "note", 8000), name: optionalText(q.name, "name", 60), scope: scopeOf(q.scope), place: optionalText(q.place, "place", 200),
          folder: optionalText(q.folder, "folder", 2000), files: q.files === undefined || q.files === null ? undefined : fileList(q.files),
          entry: optionalText(q.entry, "entry", 240), open: q.open === true ? true : undefined, ohSession: optionalText(q.ohSession, "OH session", 200),
        },
      };
    }
    case "post-mark": {
      const field = v.field as PostMarkField;
      if (!(POST_MARK_FIELDS as readonly unknown[]).includes(field)) return bad("unknown mark");
      const thread = text(v.thread, "post", 16);
      if (!THREAD_ID.test(thread)) return bad("bad post id");
      const given = v.value ?? null;
      if ((field === "archived" || field === "pinned") && typeof given !== "boolean") return bad(`${field} is not true or false`);
      if (field === "title" && given !== null) text(given, "title", 2000);
      if (field === "opened" && Number.isNaN(Date.parse(text(given, "opened", 40)))) return bad("opened is not a time");
      return { ...envelope, kind: "post-mark", thread, field, value: given };
    }
    case "use": {
      if (v.what !== "brief" && v.what !== "show" && v.what !== "copy") return bad("unknown use");
      const post = optionalText(v.post, "post", 16);
      if (post !== undefined && !THREAD_ID.test(post)) return bad("bad post id");
      const shown = v.shown === undefined ? undefined : Number.isSafeInteger(v.shown) && (v.shown as number) >= 0 && (v.shown as number) <= 1000 ? (v.shown as number) : bad("bad count");
      return { ...envelope, kind: "use", what: v.what, scope: v.scope === undefined ? undefined : scopeOf(v.scope), post, shown };
    }
    case "open":
    case "close": {
      const thread = text(v.thread, "post id", 16);
      if (!THREAD_ID.test(thread)) return bad("bad post id");
      return { ...envelope, kind: v.kind, thread, ohSession: optionalText(v.ohSession, "OH session", 200) };
    }
    case "panel": {
      if (!isPanelAction(v.action)) return bad("unknown panel action");
      const ohSession = text(v.ohSession, "OH session", 200).trim();
      if (!ohSession) return bad("a panel request needs its OH session");
      const thread = optionalText(v.thread, "post id", 16);
      if (thread !== undefined && !THREAD_ID.test(thread)) return bad("bad post id");
      if ((v.action === "open" || v.action === "close") && !thread) return bad("this panel action needs a post");
      if ((v.action === "show" || v.action === "hide") && thread) return bad("this panel action takes no post");
      return { ...envelope, kind: "panel", action: v.action, ohSession, thread };
    }
    default:
      // A kind this build has not heard of was added later.
      if (typeof v.kind === "string" && /^[a-z][a-z-]{0,39}$/.test(v.kind)) throw new NewerRecordError();
      return bad("no kind");
  }
}

// ---- applying ----

function who(r: SpongeRecord): Who {
  return { kind: r.by.kind, app: r.by.app, session: r.session };
}

export type Applied =
  | { kind: "save"; sighting: Sighting | null }
  | { kind: "mark" }
  | { kind: "search"; id: string }
  | { kind: "feedback"; result: ReturnType<typeof recordFeedback> }
  | { kind: "post"; created: boolean; thread: string; shareThread?: string }
  | { kind: "post-mark"; recorded: boolean }
  | { kind: "use" }
  | { kind: "open" | "close" | "panel" };

/**
 * Apply one checked record. `handedIn` is for a record that came through the drop folder: it was
 * made earlier, by a program this one cannot vouch for. `read` gives a post's files.
 */
export function applyRecord(store: LinksStore, r: SpongeRecord, handedIn = false, read?: (f: PostFile) => Uint8Array): Applied {
  switch (r.kind) {
    case "save": {
      // A sandboxed program can claim anyone wrote the record. A person's own link is kept for
      // good and ranks higher, so a handed-in save in a person's name is recorded as relayed.
      const by: Principal = handedIn && r.by.kind === "human" ? { kind: "human", via: "relay", app: r.by.app } : r.by;
      const sighting = store.save({ url: r.url, secret: r.secret, note: r.note, title: r.title, by, session: r.session, project: r.project, source: handedIn ? "drop" : "cli", at: r.at, id: r.id });
      if (!sighting && handedIn) return bad("not a web address");
      return { kind: "save", sighting };
    }
    case "mark": {
      if (!store.link(r.key)) return bad("no such link");
      // A handed-in mark is placed by when it was made, and never ahead of this Mac's clock, so
      // whatever the person does from now on wins over it.
      const made = handedIn ? { id: `r${r.id}`, stamp: stampAt(Math.min(Date.parse(r.at), store.now().getTime()), `${store.device.id}~${r.id}`) } : undefined;
      store.mark(r.key, r.field, r.value, made);
      return { kind: "mark" };
    }
    case "post": {
      const by: Principal = handedIn && r.by.kind === "human" ? { kind: "human", via: "relay", app: r.by.app } : r.by;
      // Never ahead of this Mac's clock: a version newer than the person's archive brings the
      // post back, so one dated ahead would undo an archive the person makes in the meantime.
      const at = handedIn ? new Date(Math.min(Date.parse(r.at), store.now().getTime())).toISOString() : r.at;
      const added = store.posts.add({ ...r.post, folder: r.post.folder ?? r.project, id: r.id, at, by, session: r.session }, handedIn ? "drop" : "cli", read);
      const shareThread = store.posts.shareThread(r.post.kind, r.post.url, added.thread, r.post.name);
      return shareThread === added.thread ? { kind: "post", ...added } : { kind: "post", ...added, shareThread };
    }
    case "post-mark": {
      // Opens are the person's, recorded by the panel where they open a post. They keep its files
      // and count toward the open rate, so a session can't hand one in.
      if (handedIn && r.field === "opened") return bad("only the person's panel records an open");
      if (!store.posts.view(r.thread)) return bad("no such post");
      const made = handedIn ? { id: `r${r.id}`, stamp: stampAt(Math.min(Date.parse(r.at), store.now().getTime()), `${store.device.id}~${r.id}`) } : undefined;
      return { kind: "post-mark", recorded: store.posts.mark(r.thread, r.field, r.value, made) };
    }
    case "use": {
      store.posts.recordUse({ id: r.id, at: r.at, what: r.what, by: r.by, session: r.session, scope: r.scope, post: r.post, shown: r.shown });
      return { kind: "use" };
    }
    case "open":
    case "close":
    case "panel": {
      const view = r.thread ? store.posts.view(r.thread) : null;
      if (r.thread && !view) return bad("no such post");
      if (view?.kind === "note") return bad("a note is not opened");
      const what = r.kind === "panel" ? `panel-${r.action}` as const : r.kind;
      store.posts.recordUse({ id: r.id, at: r.at, what, by: r.by, session: r.session, ohSession: r.ohSession, scope: view?.scope, post: r.thread });
      return { kind: r.kind };
    }
    case "search": {
      try {
        return { kind: "search", id: recordSearch(store, { by: who(r), command: r.command, query: r.query, filters: r.filters, results: r.results, at: r.at, id: r.search }) };
      } catch (error) {
        if (error instanceof SearchIdTakenError) return bad("search id already used");
        throw error;
      }
    }
    case "feedback": {
      try {
        return { kind: "feedback", result: recordFeedback(store, { search: r.search, verdict: r.verdict, keys: r.keys, noise: r.noise, found: r.found, note: r.note, by: who(r), at: r.at }) };
      } catch (error) {
        // recordFeedback refuses an address that is not one; for a handed-in record that is a bad record.
        if (handedIn && error instanceof Error && error.message.startsWith("Not a web address")) return bad("not a web address");
        throw error;
      }
    }
  }
}

export interface TakenIn {
  /** Records applied and removed. */
  taken: number;
  /** Records that failed a check; removed and counted, never applied. */
  refused: number;
  /** Records left in place: made by a newer build, beyond this pass's limit, or hit by a fault here. */
  left: number;
}

/** More records than this waiting is not ordinary use. The newest beyond it are removed unread. */
const MAX_WAITING = 5000;

/** Searches before the feedback that names them; then in the order they were made. */
const ORDER: Record<SpongeRecord["kind"], number> = { search: 0, save: 1, post: 1, mark: 2, "post-mark": 2, feedback: 3, use: 3, open: 3, close: 3, panel: 3 };

/**
 * Take in what sandboxed sessions handed in. Cheap when nothing waits: it lists a folder or two.
 * Safe to run from two programs at once, since each record is applied by its id.
 */
export function takeIn(store: LinksStore, folders: string[], options: { limit?: number; maxWaiting?: number; now?: Date } = {}): TakenIn {
  const out: TakenIn = { taken: 0, refused: 0, left: 0 };
  const waiting = pendingRecords(folders);
  if (!waiting.length) return out;
  const now = options.now ?? store.now();
  const limit = options.limit ?? 500;
  let lastRefusal: string | undefined;
  const refuse = (remove: () => void, why: string) => {
    remove();
    out.refused++;
    lastRefusal = why;
  };
  // One pass reads a limited number of records, whatever a sandboxed program left here.
  for (const p of waiting.splice(options.maxWaiting ?? MAX_WAITING)) refuse(p.remove, "too many records waiting");
  const checked: { record: SpongeRecord; remove: () => void; read: (f: PostFile) => Uint8Array }[] = [];
  for (const p of waiting) {
    if (checked.length >= limit) {
      out.left++;
      continue;
    }
    try {
      const record = parseRecord(p.read().record, now);
      if (record.id !== p.id) bad("id does not match its folder");
      checked.push({ record, remove: p.remove, read: (f) => p.file(f, LIMITS.fileBytes) });
    } catch (error) {
      if (error instanceof RecordGoneError) continue; // another program took it in first
      if (error instanceof NewerRecordError) out.left++;
      else if (error instanceof BadRecordError) refuse(p.remove, error.message);
      else throw error;
    }
  }
  checked.sort((a, b) => ORDER[a.record.kind] - ORDER[b.record.kind] || a.record.at.localeCompare(b.record.at) || a.record.id.localeCompare(b.record.id));
  for (const c of checked) {
    try {
      applyRecord(store, c.record, true, c.read);
      c.remove();
      out.taken++;
    } catch (error) {
      if (isAccessError(error)) throw error; // this program cannot write the store after all
      if (error instanceof RecordGoneError) continue; // another program took it in first
      if (error instanceof BadRecordError) refuse(c.remove, error.message);
      else out.left++; // a fault here, not in the record: leave it for a later pass
    }
  }
  if (out.taken) store.addToCounter("handed_in", out.taken);
  if (out.refused) {
    store.addToCounter("refused", out.refused);
    store.setRemark("refused", `${lastRefusal} (${now.toISOString()})`);
  }
  sweepDrop(folders, now.getTime());
  return out;
}

/** How many records wait to be taken in. */
export function waitingCount(folders: string[]): number {
  return pendingRecords(folders).length;
}

/** A search that was handed in and not taken in yet, so feedback about it can name its results. */
export function waitingSearch(folders: string[], search: string, now: Date = new Date()): SearchedRecord | null {
  for (const p of pendingRecords(folders)) {
    try {
      const record = parseRecord(p.read().record, now);
      if (record.kind === "search" && record.search === search) return record;
    } catch {
      // not a record this build reads; taking in deals with it
    }
  }
  return null;
}
