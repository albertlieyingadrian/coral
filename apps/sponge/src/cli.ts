#!/usr/bin/env bun
/**
 * oh-board: the reading list every session on this Mac shares.
 */
import { DropUnavailableError, putRecord } from "@hraness/coral/drop";
import type { Assets } from "@hraness/coral/serve";
import { StoreMissingError, isAccessError, storeIsWritable } from "@hraness/coral/sqlite";
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import type { AppRuntime } from "./app-commands.ts";
import { flushBoardWake } from "./board-wake.ts";
import { loadConfig } from "./config.ts";
import { SEARCH_ID, TRIAL, formatReport, getSearch, localMidnight, newSearchId, recordSearch, report, type Verdict, type Who } from "./feedback.ts";
import { ago, when } from "./format.ts";
import { indexTranscripts } from "./indexer.ts";
import * as posts from "./post-commands.ts";
import { FilesRefusedError } from "./post-store.ts";
import { PostError, type GatheredFile } from "./posts.ts";
import { applyRecord, newEnvelope, spongeDropFolders, takeIn, waitingCount, waitingSearch, type Applied, type SpongeRecord } from "./records.ts";
import { scrubText } from "./scrub.ts";
import { count, list, search, snippet, terms, VIEWS, type Hit, type Query, type View } from "./search.ts";
import { LinksStore, StoreOutdatedError, authorName } from "./store.ts";
import type { Principal } from "./types.ts";
import { canonicalize } from "./url.ts";

import pkg from "../package.json" with { type: "json" };
import skill from "../SKILL.md" with { type: "text" };

/** Set by the compile step (src/build.ts) to the commit it was built from. */
declare const SPONGE_REVISION: string | undefined;
export const VERSION = `${pkg.version}${typeof SPONGE_REVISION === "string" ? ` (${SPONGE_REVISION})` : " (source)"}`;

export const DB_PATH = process.env.OH_BOARD_DB ?? process.env.OH_SPONGE_DB ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "oh", "sponge", "sponge.sqlite");

const HELP = `oh-board: what the sessions share with the person and with each other:
pages and files agents made for the person, notes sessions leave for the next one, and every
link people and agents sent, opened and saved, with who, when and what was said around them.

Before unfamiliar work in a repository:
  oh-board brief               Notes, links the person sent and recent posts for this repository

Show the person something, or tell later sessions something:
  oh-board post FILE…|FOLDER|URL|- --title TEXT --why TEXT
                                Put files, a page you serve or a link in the person’s Board
      --as NAME                 Keep one post current: posting to the name again adds a version
      --type md|html|txt|csv|json|svg   What - (standard input) holds
      --open                    Show it in a tab at once (only when the person asked to see it)
  oh-board note TEXT           Leave a fact for later sessions in this repository   [--global]
      --as NAME                 Keep one note current: a note to the same name takes its place
  oh-board posts [WORDS]       Posts, newest first   [--repo] [--notes] [--since 7d] [--all]
  oh-board show NAME|ID        One post: why, from where, its files' paths and other versions
  oh-board copy NAME|ID DIR    Copy a post's files into a new or empty folder, to start from them
  oh-board open NAME|ID        Show a post in a tab beside this session (only when the person asked)
  oh-board close NAME|ID       Close that tab when the person no longer needs it
  oh-board panel show|hide     Show or hide this session's Board drawer
  oh-board panel focus [POST]  Focus the library, or an already open post tab
  oh-board panel open|close POST    Open or close a post here by its name, id or Board link
  oh-board pin|unpin|archive|unarchive NAME|ID     oh-board rename NAME|ID TITLE
  oh-board guide               What to post, what to keep out, and how to read notes

Links:
  oh-board search WORDS…       Find links by title, address or the conversation around them
  oh-board recent              The reading list, newest first
  oh-board show URL            Who sent or opened one link, when, and what was said
  oh-board add URL             Save a link   [--note TEXT] [--title TEXT] [--by human]
  oh-board archive URL         Take a link off the reading list (unarchive URL puts it back)
  oh-board rename URL TITLE    Give a link a better title

  oh-board index               Read new transcript lines now   [--all] [--rebuild-derived]
  oh-board serve               Start Board's page on 127.0.0.1   [--port N] [--files-port N] [--json]
  oh-board prune               Drop what the retention rules no longer keep   [--dry-run]
  oh-board stats | export [FILE] | import FILE

Say how a search went. Every search and recent prints an id such as s7k2m9p:
  oh-board feedback ID N…      Result N was what you needed
  oh-board feedback ID none    None was   [--found URL]  where the answer turned out to be
      add to either: --noise N,…  results that should not have come up;  --note TEXT
  oh-board feedback --note TEXT   Anything else about Board
  oh-board report              How the trial is going: finds, misses, store size   [--since 7d] [--json]

Apps: small tools you make for the person, kept as folders that OH shows as tabs, each with a
page and a store of its own. \`oh-board app guide\` says how to make one; \`oh-board app help\`
lists the commands.

Filters for search and recent:
  --by human|agent|automation  Only links a person / an agent / an automation sent, saved or opened
  --view reading|visited|work|saved|archived|all
                               reading: sent or saved, without your own work (default for recent);
                               visited: pages agents opened; work: your PRs, CI, previews,
                               dashboards; all: everything
  --kind web,docs,paper,video,post,discussion,repo,pr,issue,code,package,…
  --site HOST    --since 7d|24h|2026-11-01    --limit N (search 10, recent 25)    --json

search and recent read new transcript lines first (up to about 2 seconds); --no-index skips that.

In a sandbox that may not write Board's store, brief, search, recent, posts, show, copy, stats,
report, export and guide still read it, and post, note, add, archive, unarchive, rename, pin,
unpin, open, close and feedback are handed in through a temporary folder: Board applies them the
next time it runs outside the sandbox. index, prune, import and serve need to run outside it.

History stays by default. Preview cleanup with oh-board prune --dry-run.
These limits apply when you run prune or set retention.automatic in ~/.config/oh/sponge.json.
  for good   anything saved, what you sent, and what agents sent you; posts' titles and reasons
  90 days    notes, unless pinned
  30 days    everything else agents mentioned or opened, and what subagents found; archived
             posts, unless pinned; a post's files after it was last opened (pinned ones stay),
             up to 500 MB
  14 days    your own work and other noise: your PRs, CI, previews, dashboards, your sites,
             local servers, even when you sent them (save one to keep it)
  7 days     the files of a post's earlier versions
`;

function since(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^(\d+)\s*([hdwm])$/.exec(value.trim());
  if (m) return new Date(Date.now() - Number(m[1]) * { h: 36e5, d: 864e5, w: 6048e5, m: 2592e6 }[m[2] as "h" | "d" | "w" | "m"]).toISOString();
  // A bare date means midnight here, as the person reads it.
  const t = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? localMidnight(value.trim()).getTime() : Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`--since takes 7d, 24h, 2w or a date, not ${value}`);
  return new Date(t).toISOString();
}


const VERB = { sent: "sent", visited: "opened", mentioned: "mentioned", saved: "saved" } as const;


/** Who is running this command: the person at a terminal, or an agent in a session. */
export function caller(env = process.env): { by: Principal; session?: string } {
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_SESSION_ID) return { by: { kind: "agent", provider: "anthropic", app: "claude-code" }, session: env.CLAUDE_CODE_SESSION_ID };
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_SESSION_ID) return { by: { kind: "agent", provider: "openai", app: "codex" }, session: env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID };
  return { by: { kind: "human", app: "oh-board" } };
}

/** The caller, as feedback records it. */
function who(): Who {
  const c = caller();
  return { kind: c.by.kind, app: c.by.app, session: c.session };
}

export function formatHit(h: Hit, i: number, words: string[] = []): string {
  const l = h.link;
  const lines = [`${i}. ${h.title}`, `   ${l.url}`];
  const meta: string[] = [l.own ? `${l.kind} (yours)` : l.kind, l.host];
  if (h.best) {
    const who = authorName(h.best.by);
    meta.push(`${who === "You" ? "you" : who} ${VERB[h.best.relation]} it ${ago(h.best.at)}${h.best.sessionTitle ? ` in “${h.best.sessionTitle.slice(0, 60)}”` : ""}`);
  }
  const others = h.authors.filter((a) => !h.best || a.name !== authorName(h.best.by)).slice(0, 3);
  if (others.length) meta.push(`also ${others.map((a) => `${a.name}${a.count > 1 ? ` ×${a.count}` : ""}`).join(", ")}`);
  if (l.sessions > 1) meta.push(`${l.sessions} sessions`);
  if (l.archived) meta.push("archived");
  lines.push(`   ${meta.join(" · ")}`);
  const note = h.best?.note;
  if (note) lines.push(`   note: ${note}`);
  const text = snippet(h.best?.context, words, 120);
  if (text && text !== note) lines.push(`   “${text}”`);
  return lines.join("\n");
}

function hitJson(h: Hit, words: string[]) {
  const l = h.link;
  return {
    title: h.title, url: l.url, kind: l.kind, own: !!l.own, site: l.host, firstSeen: l.first_at, lastSeen: l.last_at,
    sessions: l.sessions, authors: h.authors, archived: !!l.archived, hiddenBecause: l.noise,
    best: h.best && { ...h.best, context: snippet(h.best.context, words, 200) },
  };
}

/** What this session may do with the store. */
export interface Access {
  /** Null when this session may not write the store and there is none it can read. */
  store: LinksStore | null;
  /** This session may change the store. Otherwise its changes are handed in (records.ts). */
  writable: boolean;
  /** Why there is no store to read, when there is none. */
  unreadable?: string;
  /** Nothing was ever left on this Mac, and the command only looks, so it made no store. */
  missing?: boolean;
  /** Where a session that may not write the store leaves its records. */
  folders: string[];
}

/**
 * Commands that only show what is there. Where Board has no store yet and nothing waits to be taken
 * in, they make none: Board's first use on a Mac is the person opening it, or a session leaving
 * something or looking for a link, never a session that only looks, as the OH session card asks every
 * session to before unfamiliar work. `guide` doesn't open the store at all.
 */
const ONLY_LOOK = new Set(["brief", "posts", "show", "copy", "report", "stats", "export"]);

function openAccess(readOnly = false, onlyLooks = false): Access {
  const config = loadConfig();
  const folders = spongeDropFolders(DB_PATH);
  if (onlyLooks && !existsSync(DB_PATH) && !waitingCount(folders))
    return { store: null, writable: false, missing: true, unreadable: "Board has nothing on this Mac yet.", folders };
  if (!readOnly && storeIsWritable(DB_PATH)) {
    try {
      return { store: new LinksStore(DB_PATH, config.owner, { retention: config.retention }), writable: true, folders };
    } catch (error) {
      if (!isAccessError(error)) throw error;
    }
  }
  try {
    return { store: new LinksStore(DB_PATH, config.owner, { retention: config.retention, readOnly: true }), writable: false, folders };
  } catch (error) {
    if (error instanceof StoreMissingError)
      return {
        store: null, writable: false, folders,
        unreadable: `Board has no store on this Mac yet, and this session may not create it (${DB_PATH}). It is made the first time Board runs outside a sandbox: open the Board panel in OH, or run \`oh-board index\` in a terminal.`,
      };
    if (error instanceof StoreOutdatedError) return { store: null, writable: false, folders, unreadable: error.message };
    throw error;
  }
}

/** SQLite, or the folder posts' files go in, found at the first write that this session may not change the store. */
function refusedWrite(error: unknown): boolean {
  if (error instanceof FilesRefusedError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_READONLY");
}

/**
 * Run a command with the access this session has, and close the store afterwards. When the store
 * looked writable and SQLite refuses the first write, nothing was written, so the command runs
 * once more as a session that may only read.
 */
export async function withAccess<T>(open: (readOnly: boolean) => Access, body: (access: Access) => Promise<T>): Promise<T> {
  let access: Access | undefined = open(false);
  try {
    try {
      return await body(access);
    } catch (error) {
      if (!access.writable || !refusedWrite(error)) throw error;
      access.store?.close();
      access = undefined;
      access = open(true);
      return await body(access);
    }
  } finally {
    access?.store?.close();
    await flushBoardWake();
  }
}

const HANDED_IN = posts.HANDED_IN;

/** This session may write neither the store nor any folder a record could wait in. */
class NowhereToWriteError extends Error {
  constructor() {
    super("This session may not write Board's store or a temporary folder, so nothing was recorded. Ask to run this command outside the sandbox.");
  }
}

async function freshen(store: LinksStore, budgetMs: number, quiet: boolean): Promise<void> {
  const config = loadConfig();
  const first = store.stats().files === 0;
  // A search waits for the store's prune and upkeep a quarter of a second at most; the helper, or the next command, does the rest.
  const r = await indexTranscripts(store, { sinceMs: Date.now() - config.backfillDays * 864e5, budgetMs, pruneBudgetMs: 250 });
  if (!quiet && (r.remaining > 0 || first))
    console.error(`(${r.remaining} transcripts not read yet${first ? "; this is the first run" : ""}. Run \`oh-board index\` once to read them all.)`);
}

/** Apply a record here, or hand it in when this session may not write the store. Null means handed in. */
function commitWith(access: Access, record: SpongeRecord, files: GatheredFile[] = []): Applied | null {
  if (access.writable && access.store) {
    const data = new Map(files.map((f) => [f.path, f.data]));
    return applyRecord(access.store, record, false, (f) => {
      const bytes = data.get(f.path);
      if (!bytes) throw new PostError(`${f.path} is missing.`);
      return bytes;
    });
  }
  try {
    putRecord(access.folders, record.id, record, files.map((f) => ({ path: f.path, data: f.data })));
  } catch (error) {
    if (!(error instanceof DropUnavailableError)) throw error;
    throw new NowhereToWriteError();
  }
  return null;
}

type Values = Record<string, string | boolean | undefined>;

async function run(access: Access, command: string, rest: string[], values: Values, options: { assets?: Assets }): Promise<number> {
  const flag = (name: string) => values[name] === true;
  const option = (name: string) => (typeof values[name] === "string" ? (values[name] as string) : undefined);
  const quiet = flag("quiet") || flag("json");

  /** The store, for a command that reads it. */
  const reading = (): LinksStore => {
    if (!access.store) throw new Error(access.unreadable);
    return access.store;
  };
  /** The store, for a command that only works where the store may be written. */
  const writing = (): LinksStore => {
    if (!access.writable || !access.store) throw new Error(`\`oh-board ${command}\` changes Board's store, and this session may only read it (${DB_PATH}). Run it outside the sandbox.`);
    return access.store;
  };
  const envelope = () => {
    const c = caller();
    return newEnvelope(c.by, c.session, process.cwd());
  };
  const commit = (record: SpongeRecord, files: GatheredFile[] = []): Applied | null => commitWith(access, record, files);

  // What sandboxed sessions handed in since Board last ran where it may write.
  if (access.writable && access.store) {
    try {
      takeIn(access.store, access.folders);
    } catch (error) {
      if (refusedWrite(error)) throw error;
      if (!quiet) console.error(`(Could not take in what sandboxed sessions handed in: ${error instanceof Error ? error.message : error})`);
    }
  }

  const ctx: posts.PostContext = {
    store: access.store, unreadable: access.unreadable, missing: access.missing, writable: access.writable,
    get owner() {
      return loadConfig().owner;
    },
    cwd: process.cwd(), env: process.env, now: () => new Date(), flag, option, envelope, commit, readStdin,
    print: (text) => console.log(text),
    warn: (text) => console.error(text),
  };
  const ref = rest[0];

  const q: Query = {
    by: values.by === "human" || values.by === "agent" || values.by === "automation" ? values.by : undefined,
    view: option("view") && (VIEWS as readonly string[]).includes(option("view")!) ? (option("view") as View) : undefined,
    kinds: option("kind")?.split(",").map((s) => s.trim()).filter(Boolean),
    host: option("site"),
    since: since(option("since")),
    limit: option("limit") ? Number(option("limit")) : command === "recent" ? 25 : 10,
  };
  if (option("view") && !q.view) throw new Error(`--view takes ${VIEWS.join(", ")}`);
  if (values.by && !q.by) throw new Error("--by takes human, agent or automation");
  switch (command) {
    case "post":
      return await posts.post(ctx, rest);
    case "note":
      return posts.note(ctx, rest);
    case "brief":
      return posts.brief(ctx);
    case "posts":
      return posts.list(ctx, rest, q.since);
    case "copy":
      return posts.copy(ctx, rest[0], rest[1]);
    case "pin":
    case "unpin":
      return posts.markPost(ctx, command, ref, rest.slice(1));
    case "open":
    case "close":
      return posts.tab(ctx, command, ref);
    case "panel":
      return posts.panel(ctx, rest);
    case "search":
    case "recent": {
      const store = reading();
      if (access.writable && !flag("no-index")) await freshen(store, 2000, quiet);
      const text = command === "search" ? rest.join(" ") : "";
      if (command === "search" && !text.trim()) throw new Error("search needs words: oh-board search bun sqlite fts");
      const view = command === "recent" ? (q.view ?? "reading") : q.view;
      const hits = command === "search" ? search(store, { ...q, text }) : list(store, { ...q, view });
      const words = terms(text);
      const filters = { view, by: q.by, kinds: q.kinds, host: q.host, since: q.since };
      const results = hits.map((h) => h.link.key);
      let id: string | undefined;
      try {
        if (access.writable) id = recordSearch(store, { by: who(), command, query: text, filters, results });
        else {
          // The id is made here so it can be printed now; the search itself is recorded when it is taken in.
          const made = newSearchId();
          commit({ ...envelope(), kind: "search", search: made, command, query: scrubText(text.trim()).slice(0, 500), filters, results });
          id = made;
        }
      } catch (error) {
        if (refusedWrite(error)) throw error;
        if (!flag("quiet"))
          console.error(
            error instanceof NowhereToWriteError
              ? "(This search was not recorded: this session may not write Board's store or a temporary folder.)"
              : `(This search was not recorded: ${error instanceof Error ? error.message : error})`,
          );
      }
      if (!access.writable && !quiet) {
        const last = store.lastIndexedAt();
        // While Board's panel is open the store is seconds behind; say so only when it is not.
        if (!last || Date.now() - Date.parse(last) > 120_000)
          console.error(`(This session may only read Board's store, so new transcript lines were not read first. ${last ? `They were last read ${ago(last)}.` : "None have been read yet."})`);
      }
      if (flag("json")) {
        console.log(JSON.stringify({ search: id ?? null, hits: hits.map((h) => hitJson(h, words)) }, null, 2));
        return 0;
      }
      if (!hits.length) console.log(command === "search" ? `No links match “${text}”. Try fewer or different words, or --view all.` : "Nothing here yet.");
      else {
        console.log(hits.map((h, i) => formatHit(h, i + 1, words)).join("\n\n"));
        if (command === "recent") console.log(`\n${count(store, { ...q, view })} in this view.`);
      }
      if (id)
        console.log(
          hits.length
            ? `\nSearch ${id}. Once you know, say how it went: \`oh-board feedback ${id} N\` if result N was what you needed, or \`oh-board feedback ${id} none --found URL\` with where the answer was.`
            : `\nSearch ${id}. If you find it elsewhere: \`oh-board feedback ${id} none --found URL\`.`,
        );
      return 0;
    }
    case "show": {
      const store = reading();
      if (posts.isPost(store, ref, ctx.cwd)) return posts.show(ctx, ref);
      const link = rest[0] ? store.resolve(rest[0]) : null;
      if (!link) throw new Error("No such link or post. Give a link's address as search shows it, or a post's name or id as posts shows it.");
      const sightings = store.sightingsOf(link.key);
      const keptUntil = store.keptUntil(link.key);
      if (flag("json")) {
        console.log(JSON.stringify({ link: { ...link, authors: JSON.parse(link.authors) }, keptUntil, sightings }, null, 2));
        return 0;
      }
      console.log(`${link.custom_title || link.title}\n${link.url}\n${link.kind}${link.own ? " (yours)" : ""} · ${link.host} · first ${ago(link.first_at)} · last ${ago(link.last_at)} · ${link.sessions} sessions${link.noise ? ` · hidden from the reading list: ${link.noise}` : ""}`);
      console.log(keptUntil ? `Kept until ${keptUntil.slice(0, 10)} unless it is seen again or saved.` : "Kept for good.");
      const first = sightings.at(-1);
      if (first) console.log(`First: ${authorName(first.by)} ${VERB[first.relation]} it ${when(first.at)}${first.sessionTitle ? ` in “${first.sessionTitle.slice(0, 70)}”` : ""}.`);
      const shown = Number(option("limit") ?? 20);
      if (sightings.length > shown) console.log(`The newest ${shown} of ${sightings.length} times it came up:`);
      for (const s of sightings.slice(0, shown)) {
        console.log(`\n- ${authorName(s.by)} ${VERB[s.relation]} it ${when(s.at)}${s.sessionTitle ? ` in “${s.sessionTitle.slice(0, 70)}”` : ""}${s.project ? ` (${s.project.replace(homedir(), "~")})` : ""}`);
        if (s.note) console.log(`  note: ${s.note}`);
        if (s.context) console.log(`  “${s.context.slice(0, 400)}”`);
      }
      return 0;
    }
    case "add": {
      const url = rest[0];
      if (!url) throw new Error("add needs an address: oh-board add https://… --note 'why it matters'");
      const c = canonicalize(url.trim());
      if (!c) throw new Error(`Not a web address: ${url}`);
      const e = envelope();
      const by: Principal = values.by === "human" && e.by.kind === "agent" ? { kind: "human", via: "relay", app: e.by.app } : e.by;
      // The record holds the address and words as they will be stored: any credential is replaced here.
      const applied = commit({
        ...e, by, kind: "save", url: c.url, secret: c.secret || undefined,
        note: option("note")?.trim() ? scrubText(option("note")!.trim()).slice(0, 2000) : undefined,
        title: option("title")?.trim() ? scrubText(option("title")!.trim()).slice(0, 300) : undefined,
      });
      if (c.secret) console.error("A credential in the address was replaced before saving.");
      if (!applied) {
        if (flag("json")) console.log(JSON.stringify({ saved: c.url, handedIn: true, by: authorName(by) }));
        else console.log(`Handed in: ${c.url}\n${HANDED_IN}`);
        return 0;
      }
      const s = applied.kind === "save" ? applied.sighting : null;
      if (!s) throw new Error(`Not a web address: ${url}`);
      const link = access.store!.link(s.key)!;
      if (flag("json")) console.log(JSON.stringify({ saved: s.url, title: link.title, by: authorName(by) }));
      else console.log(`Saved ${s.url}${link.sightings > 1 ? ` (seen ${link.sightings - 1} times before)` : ""}`);
      return 0;
    }
    case "archive":
    case "unarchive":
    case "rename": {
      if (posts.isPost(access.store, ref, ctx.cwd)) return posts.markPost(ctx, command, ref, rest.slice(1));
      const link = rest[0] ? reading().resolve(rest[0]) : null;
      if (!link) throw new Error("No such link or post.");
      const title = command === "rename" ? rest.slice(1).join(" ").trim() : "";
      if (command === "rename" && !title) throw new Error("rename needs a title");
      const applied = commit(
        command === "rename"
          ? { ...envelope(), kind: "mark", key: link.key, field: "title", value: scrubText(title).slice(0, 300) }
          : { ...envelope(), kind: "mark", key: link.key, field: "archived", value: command === "archive" },
      );
      const did = command === "rename" ? "Renamed" : command === "archive" ? "Archived" : "Back on the list";
      console.log(applied ? `${did}: ${link.url}` : `Handed in: ${command} ${link.url}\n${HANDED_IN}`);
      return 0;
    }
    case "index": {
      const store = writing();
      const config = loadConfig();
      if (flag("rebuild-derived")) store.rebuildDerived();
      let n = 0;
      const r = await indexTranscripts(store, {
        sinceMs: flag("all") ? 0 : Date.now() - config.backfillDays * 864e5,
        onFile: () => {
          if (!flag("quiet") && ++n % 250 === 0) console.error(`… ${n} files`);
        },
      });
      const s = store.stats();
      console.log(`Read ${(r.bytes / 1e6).toFixed(1)} MB from ${r.files} transcripts in ${r.seconds.toFixed(1)} s: ${r.added} new sightings. ${s.links} links, ${s.readingList} on the reading list.`);
      return 0;
    }
    case "feedback": {
      const [first, ...more] = rest;
      const id = first && SEARCH_ID.test(first.toLowerCase()) ? first.toLowerCase() : undefined;
      if (first && !id && first !== "none" && !/^\d/.test(first)) throw new Error(`${first} is not a search id. Use the id printed under the results, like s7k2m9p.`);
      const tokens = id ? more : rest;
      // The search is in the store, or, when it ran in a sandbox moments ago, still waiting to be taken in.
      const recorded = id && access.store ? getSearch(access.store, id) : null;
      const waiting = id && !recorded && !access.writable ? waitingSearch(access.folders, id) : null;
      const s = recorded ? { id: recorded.id, results: recorded.results } : waiting ? { id: waiting.search, results: waiting.results } : null;
      if (id && !s) throw new Error(`No search ${id} in this store. Use the id printed under the results.`);
      const none = tokens.includes("none");
      const numbers = tokens.filter((t) => t !== "none").flatMap((t) => t.split(",")).map((t) => t.trim()).filter(Boolean);
      const noiseNumbers = option("noise")?.split(",").map((t) => t.trim()).filter(Boolean) ?? [];
      const foundGiven = option("found");
      if (!s && (numbers.length || none || noiseNumbers.length || foundGiven))
        throw new Error("Result numbers, none, --noise and --found need the search id first: oh-board feedback s7k2m9p 2");
      const pick = (n: string) => {
        const i = Number(n);
        if (!Number.isInteger(i) || i < 1 || i > s!.results.length)
          throw new Error(`Search ${s!.id} showed ${s!.results.length} result${s!.results.length === 1 ? "" : "s"}; ${n} is not one of them.`);
        return s!.results[i - 1]!;
      };
      const keys = numbers.map(pick);
      const noise = noiseNumbers.map(pick);
      if (keys.length && (none || foundGiven)) throw new Error("Give the result numbers that helped, or none, not both.");
      const verdict: Exclude<Verdict, "opened"> = keys.length ? "helped" : none || foundGiven ? "missed" : "note";
      const note = option("note")?.trim() ? scrubText(option("note")!.trim()).slice(0, 2000) : undefined;
      if (verdict === "note" && !noise.length && !note) throw new Error("feedback needs result numbers, none, --noise or --note. See oh-board help.");
      const found = foundGiven ? canonicalize(foundGiven.trim()) : null;
      if (foundGiven && !found) throw new Error(`Not a web address: ${foundGiven}`);
      const applied = commit({ ...envelope(), kind: "feedback", search: s?.id, verdict, keys, noise, found: found?.url, note });
      const said =
        verdict === "helped" ? `result ${numbers.join(", ")} ${numbers.length > 1 ? "were" : "was"} what you needed`
        : verdict === "missed" ? `none of the results was what you needed${found ? `; it was ${found.url}` : ""}`
        : noise.length ? `result ${noiseNumbers.join(", ")} should not have come up` : "your note";
      if (!applied || applied.kind !== "feedback") {
        console.log(flag("json") ? JSON.stringify({ handedIn: true }) : `Handed in: ${said}.\n${HANDED_IN}`);
        return 0;
      }
      const r = applied.result;
      if (flag("json")) {
        console.log(JSON.stringify(r));
        return 0;
      }
      const placed =
        r.where === "in Sponge" ? ` Board had it before your search${r.rank ? ` and ranked it ${r.rank}` : ", but this search doesn't bring it up"}.`
        : r.where === "not in Sponge yet" ? " Board hadn't seen it before your search." : "";
      console.log(r.added ? `Recorded: ${said}.${placed}` : `Already recorded: ${said}.`);
      return 0;
    }
    case "report": {
      const config = loadConfig();
      const start = config.trial?.start;
      const from = since(option("since")) ?? (start ? localMidnight(start).toISOString() : new Date(Date.now() - TRIAL.days * 864e5).toISOString());
      const r = report(reading(), { since: from, trialStart: start });
      console.log(flag("json") ? JSON.stringify(r, null, 2) : formatReport(r));
      return 0;
    }
    case "stats": {
      const store = reading();
      const stats = store.stats();
      console.log(
        JSON.stringify(
          {
            ...stats,
            handedIn: { ...stats.handedIn, waiting: waitingCount(access.folders) },
            access: access.writable ? "read and write" : "read only",
            retention: store.retention, device: store.device, db: DB_PATH,
          },
          null,
          2,
        ),
      );
      return 0;
    }
    case "prune": {
      const store = writing();
      const r = flag("dry-run") ? store.prune({ dryRun: true }) : (await store.pruneGently())!;
      if (flag("json")) console.log(JSON.stringify(r));
      else if (r.waitedFor)
        console.log("Nothing pruned yet: Board is still bringing the store up to date for settings another program read. It prunes once that is done.");
      else {
        const dry = flag("dry-run");
        console.log(`${dry ? "Would drop" : "Dropped"} ${r.sightings} sightings and ${r.searches} old searches nobody judged; ${r.links} links ${dry ? "would leave" : "left"} the store.`);
        if (r.posts || r.postFiles)
          console.log(`${dry ? "Would remove" : "Removed"} ${r.posts} posts and notes, and the files of ${r.postFiles} posts (${(r.postBytes / 1e6).toFixed(1)} MB).`);
      }
      return 0;
    }
    case "export": {
      const store = reading();
      const out = rest[0] ? Bun.file(rest[0]).writer() : null;
      for (const line of store.exportLines()) out ? out.write(line + "\n") : process.stdout.write(line + "\n");
      await out?.end();
      return 0;
    }
    case "import": {
      const store = writing();
      if (!rest[0] || !existsSync(rest[0])) throw new Error("import needs a file made by export");
      const lines: string[] = [];
      for await (const line of createInterface({ input: createReadStream(rest[0]) })) lines.push(line);
      const r = store.importLines(lines);
      console.log(`Added ${r.sightings} sightings, ${r.marks} marks and ${r.posts} posts. Posts' files are not part of an export.`);
      return 0;
    }
    case "serve": {
      const store = writing();
      const { serveLinks } = await import("./server.ts");
      const config = loadConfig();
      const served = await serveLinks(store, {
        port: option("port") ? Number(option("port")) : undefined,
        filesPort: option("files-port") ? Number(option("files-port")) : undefined,
        assets: options.assets,
        live: {
          sinceMs: () => Date.now() - config.backfillDays * 864e5,
          drop: access.folders,
          storeFile: DB_PATH,
          onError: (where, error) => console.error(`${where}:`, error instanceof Error ? error.message : error),
        },
      });
      if (flag("json")) {
        // One JSON object per line, for OH. The first gives the page's address and where posted
        // files load; the rest are events: what waits for the person, and asks to open or close a tab.
        const line = (value: object) => console.log(JSON.stringify(value));
        line({ url: served.url, port: served.port, files: served.files.origin });
        line({ event: "attention", ...served.events.attention() });
        served.events.onAttention((attention) => line({ event: "attention", ...attention }));
        served.events.onTab(({ what, ...request }) => line({ event: what, ...request }));
        // Asks from just before it started, such as the post whose `--open` got OH to start it.
        for (const { what, ...request } of served.events.recentRequests()) line({ event: what, ...request });
      } else console.log(`Board is at ${served.url}\nPosted files open from ${served.files.origin}.\nStop with Control-C.`);
      await new Promise<void>((resolve) => {
        const stop = () => void served.close().then(resolve, resolve);
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        process.stdin.on("end", () => flag("json") && stop()); // a parent that started us with --json stops us by closing stdin
        if (flag("json")) process.stdin.resume();
      });
      return 0;
    }
    default:
      console.error(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

export async function main(argv = process.argv.slice(2), options: { assets?: Assets; appRuntime?: AppRuntime } = {}): Promise<number> {
  if (argv[0] === "sync") {
    try {
      const op = argv[1];
      if (argv.length !== 2 || !op) throw new Error("Board sync needs one operation.");
      if (op === "version") { console.log('{"v":1,"board_post":true}'); return 0; }
      const { boardSync, CATALOG_BYTES } = await import("./board-sync.ts");
      const input = op === "peers" ? {} : JSON.parse(new TextDecoder().decode(await readStdin(CATALOG_BYTES + 512)));
      const config = loadConfig();
      const store = new LinksStore(DB_PATH, config.owner, { retention: config.retention });
      try { console.log(JSON.stringify(boardSync(store, op, input))); }
      finally { store.close(); await flushBoardWake(); }
      return 0;
    } catch (error) {
      console.error(error instanceof Error ? error.message : "Invalid Board sync request.");
      return 1;
    }
  }
  // `oh-board app …` has options of its own, and opens Board's store only when an app posts. Its
  // runtime loads only for it, so search, recent and the rest start as fast as before.
  const first = argv.findIndex((a) => !a.startsWith("-"));
  if (first >= 0 && argv[first] === "app") {
    try {
      const { appCommand } = await import("./app-commands.ts");
      return await appCommand([...argv.slice(0, first), ...argv.slice(first + 1)], {
        env: process.env,
        cwd: process.cwd(),
        runtime: options.appRuntime,
        who: caller(),
        owner: () => loadConfig().owner,
        commit: async (record, files) => withAccess(openAccess, async (access) => commitWith(access, record, files)),
        readStdin,
        print: (text) => console.log(text),
        warn: (text) => console.error(text),
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      return 1;
    }
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      by: { type: "string" }, view: { type: "string" }, kind: { type: "string" }, site: { type: "string" }, since: { type: "string" },
      limit: { type: "string" }, json: { type: "boolean" }, "no-index": { type: "boolean" }, note: { type: "string" }, title: { type: "string" },
      port: { type: "string" }, "files-port": { type: "string" }, all: { type: "boolean" }, "rebuild-derived": { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" }, quiet: { type: "boolean", short: "q" },
      found: { type: "string" }, noise: { type: "string" }, version: { type: "boolean" },
      why: { type: "string" }, as: { type: "string" }, open: { type: "boolean" }, type: { type: "string" }, global: { type: "boolean" },
      repo: { type: "boolean" }, notes: { type: "boolean" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.version || command === "version") {
    console.log(`oh-board ${VERSION}`);
    return 0;
  }
  if (!command || values.help || command === "help") {
    console.log(HELP);
    return 0;
  }
  if (command === "guide") {
    console.log(skill.replace(/^---\n[\s\S]*?\n---\n+/, ""));
    return 0;
  }
  try {
    const onlyLooks = ONLY_LOOK.has(command);
    return await withAccess((readOnly) => openAccess(readOnly, onlyLooks), (access) => run(access, command, rest, values, options));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

/**
 * A reader of standard input, refused past `maxBytes`. Standard input can be read once, and a
 * command that withAccess runs again as a reader asks for it again, so every call after the
 * first gets the same bytes, or the same refusal.
 */
export function stdinReader(source: () => AsyncIterable<Uint8Array>): (maxBytes: number) => Promise<Uint8Array> {
  let read: Promise<Uint8Array> | undefined;
  return (maxBytes) =>
    (read ??= (async () => {
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of source()) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new PostError(`Standard input is over ${maxBytes / 1e6} MB, the most one file may hold.`);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    })());
}

const readStdin = stdinReader(() => process.stdin as AsyncIterable<Uint8Array>);

if (import.meta.main) process.exit(await main());
