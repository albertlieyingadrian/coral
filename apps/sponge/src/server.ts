import { postPreview } from "./post-preview.ts";
import { json, serveLocal, type Assets, type CallContext, type Served } from "@hraness/coral/serve";
import { buildUi } from "./build.ts";
import { nudgeBoard } from "./board-wake.ts";
import { fileStatus, preferFile } from "./board-files.ts";
import { StoreEvents, type Change } from "./events.ts";
import { getSearch, recordFeedback, recordSearch, type Filters, type Who } from "./feedback.ts";
import { FOR_PERSON, forYou, places } from "./foryou.ts";
import { snippetMarkdown } from "@hraness/coral/markdown";
import { Live, type LiveOptions } from "./live.ts";
import { checkPost, noteTitle, postLink, POST_MARK_FIELDS, PostError, type PostKind, type PostMarkField, type PostView } from "./posts.ts";
import { newEnvelope } from "./records.ts";
import { count, list, search, snippet, terms, VIEWS, type Query, type View } from "./search.ts";
import { MARK_FIELDS, authorName, type LinksStore, type MarkField } from "./store.ts";
import type { Principal } from "./types.ts";
import { serveViewer, type Viewer } from "./viewer.ts";

function filtersOf(value: unknown): Filters {
  const f = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const view = typeof f.view === "string" && (VIEWS as readonly string[]).includes(f.view) ? (f.view as View) : undefined;
  const by = f.by === "human" || f.by === "agent" || f.by === "automation" ? f.by : undefined;
  const kinds = Array.isArray(f.kinds) ? f.kinds.filter((k): k is string => typeof k === "string").slice(0, 20) : undefined;
  return { view, by, kinds };
}

/** A person in the panel; the page cannot tell which session it sits under. */
const PANEL: Who = { kind: "human", app: "panel" };
/** The person, as the author of what they write in the page. */
const PERSON: Principal = { kind: "human", app: "oh-board" };

function query(url: URL): Query {
  const p = url.searchParams;
  const view = p.get("view");
  const by = p.get("by");
  return {
    text: p.get("q") ?? undefined,
    view: view && (VIEWS as readonly string[]).includes(view) ? (view as View) : undefined,
    by: by === "human" || by === "agent" || by === "automation" ? by : undefined,
    kinds: p.get("kind")?.split(",").filter(Boolean),
    host: p.get("site") ?? undefined,
    since: p.get("since") ?? undefined,
    limit: Math.min(200, Number(p.get("limit") ?? 60) || 60),
    offset: Number(p.get("offset") ?? 0) || 0,
  };
}

async function body(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 64_000) throw new Error("too large");
  const value = JSON.parse(text);
  return value && typeof value === "object" ? value : {};
}

/** Links changes reach a page at most this often; posts changes go at once. */
const LINKS_EVERY_MS = 5_000;

/**
 * The page's stream of changes (server-sent events). It opens with `attention`, how many posts wait
 * for the person, then sends `change` with what changed and that count again, and nothing else: no
 * timer runs for a page that is open and idle.
 */
function changeStream(events: StoreEvents, request: Request, context?: CallContext): Response {
  context?.keepOpen();
  const encoder = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const pending: Change = { links: false, posts: false };
      let linksAt = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const send = (text: string) => {
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const flush = () => {
        clearTimeout(timer);
        timer = undefined;
        const now = Date.now();
        const links = pending.links && now - linksAt >= LINKS_EVERY_MS;
        if (links || pending.posts) {
          if (links) {
            linksAt = now;
            pending.links = false;
          }
          const posts = pending.posts;
          pending.posts = false;
          send(`event: change\ndata: ${JSON.stringify({ links, posts, new: events.attention().new })}\n\n`);
        }
        if (pending.links) timer = setTimeout(flush, linksAt + LINKS_EVERY_MS - now);
      };
      const off = events.onChange((change) => {
        pending.links ||= change.links;
        pending.posts ||= change.posts;
        if (change.posts || !timer) flush();
      });
      stop = () => {
        off();
        clearTimeout(timer);
        try {
          controller.close();
        } catch {
          // closed already
        }
      };
      request.signal.addEventListener("abort", () => stop());
      // How long a page waits before it connects again after the stream drops.
      send("retry: 2000\n\n");
      send(`event: attention\ndata: ${JSON.stringify({ new: events.attention().new })}\n\n`);
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

/**
 * The page's calls. With `events`, it also serves the stream of changes and reports its own writes;
 * with `viewer`, posts say where their files open.
 */
export function linksApi(store: LinksStore, events?: StoreEvents, viewer?: Viewer) {
  const handle = linksCalls(store, viewer);
  return async (request: Request, path: string, url: URL, context?: CallContext): Promise<Response | null> => {
    if (events && request.method === "GET" && path === "/api/events") return changeStream(events, request, context);
    try {
      return await handle(request, path, url);
    } finally {
      if (events && request.method !== "GET" && request.method !== "HEAD") events.check();
    }
  };
}

/**
 * A post as the page shows it: with its author's name and, for files, where the viewer opens it
 * (`view`) and where each file is (`filesAt` and the file's path).
 */
function shower(store: LinksStore, viewer?: Viewer) {
  const deviceName = (id: string) => {
    if (id === store.device.id) return store.device.name;
    if (!store.db.query("SELECT 1 FROM sqlite_master WHERE name='board_origins'").get()) return null;
    return (store.db.query("SELECT name FROM board_origins WHERE device=?").get(id) as {name:string}|null)?.name ?? null;
  };
  return <T extends PostView>(p: T) => ({
    ...p,
    whyHtml: snippetMarkdown(p.why),
    bodyHtml: snippetMarkdown(p.body),
    deviceName: deviceName(p.device),
    ...(p.kind === "file" ? fileStatus(store,p.id,p.filesHere) : {}),
    link: p.kind === "note" ? null : postLink(store.posts.shareThread(p.kind, p.url, p.thread, p.name), p.title).link,
    who: authorName(p.by),
    view: p.kind === "file" ? (viewer?.address(p) ?? null) : null,
    filesAt: p.kind === "file" && p.filesHere && viewer ? viewer.root(p.id) : null,
    elsewhere: p.device !== store.device.id,
  });
}

/** Search words for posts and notes: what the person typed, split at spaces. */
const wordsOf = (url: URL) => (url.searchParams.get("q") ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 8);

/** For you, posts and notes. */
function postCalls(store: LinksStore, viewer?: Viewer) {
  const shown = shower(store, viewer);
  return async (request: Request, path: string, url: URL): Promise<Response | null> => {
    if (request.method === "GET" && path === "/api/foryou") {
      const f = forYou(store, { now: store.now(), ohSession: url.searchParams.get("session") || null });
      return json({
        ...f,
        posted: { ...f.posted, items: f.posted.items.map(shown) },
        fromYou: { ...f.fromYou, items: f.fromYou.items.map((l) => ({ ...l, noteHtml: snippetMarkdown(l.note) })) },
      });
    }
    // The person looked at For you: posts up to the newest one shown are no longer new.
    if (request.method === "POST" && path === "/api/seen") {
      const b = await body(request);
      if (typeof b.through !== "string" || Number.isNaN(Date.parse(b.through))) return json({ error: "through is not a time" }, 400);
      return json({ seen: store.markForYouSeen(new Date(b.through)) });
    }
    if (request.method === "GET" && path === "/api/post-preview") {
      const thread = url.searchParams.get("thread") ?? "";
      const post = /^(?:[0-9a-f]{16}|n[0-9a-f]{15})$/.test(thread) ? store.posts.view(thread) : null;
      if (!post || post.kind === "note") return json({ error: "There is no such post." }, 404);
      return json(await postPreview(post, store.posts.folderOf({ id: post.id, files_here: Number(post.filesHere) })));
    }
    // One post's newest version, for OH: a tab keeps the post's thread and asks for its address each
    // time it loads, since the file viewer's addresses change when Board starts again.
    if (request.method === "GET" && path === "/api/post") {
      const thread = (url.searchParams.get("thread") ?? "").slice(0, 64);
      const version = url.searchParams.get("version");
      const view = thread ? store.posts.view(thread,version) : null;
      if (view?.kind === "file" && !view.filesHere) preferFile(store,view.id);
      if (!view && /^(?:[0-9a-f]{16}|n[0-9a-f]{15})$/.test(thread)) nudgeBoard(store.db.filename);
      if (!view || view.kind === "note") return json({ error: "There is no such post." }, 404);
      if (url.searchParams.get("shares") === "1") {
        const shares = store.posts.linkShares(view).map(({ by_json, ...share }) => ({
          ...share, who: authorName(JSON.parse(by_json)), whyHtml: snippetMarkdown(share.why),
        }));
        return json({ post: shown(view), shares });
      }
      return json({ post: shown(view) });
    }
    if (request.method === "GET" && path === "/api/posts") {
      const kinds = (url.searchParams.get("kind") ?? "").split(",").filter((k): k is PostKind => (FOR_PERSON as string[]).includes(k));
      const filter = { kinds: kinds.length ? kinds : FOR_PERSON, words: wordsOf(url), archived: url.searchParams.get("archived") === "1", pinnedFirst: true };
      const limit = Math.min(200, Number(url.searchParams.get("limit") ?? 100) || 100);
      return json({ posts: store.posts.list({ ...filter, limit }).map(shown), total: store.posts.count(filter) });
    }
    if (request.method === "POST" && path === "/api/posts/mark") {
      const b = await body(request);
      const thread = String(b.thread ?? "");
      const field = String(b.field ?? "") as PostMarkField;
      const before = store.posts.view(thread);
      if (!(POST_MARK_FIELDS as readonly string[]).includes(field) || !before) return json({ error: "bad mark" }, 400);
      // An open is now, as the server tells time; the page's clock may be off.
      const recorded = store.posts.mark(thread, field, field === "opened" ? store.now().toISOString() : (b.value ?? null));
      return json({ recorded, post: shown(store.posts.view(thread)!) });
    }
    if (request.method === "GET" && path === "/api/notes") {
      const scope = url.searchParams.get("scope");
      const filter = {
        kinds: ["note"] as PostKind[], words: wordsOf(url), archived: url.searchParams.get("archived") === "1", pinnedFirst: true,
        scope: scope === null || scope === "" ? undefined : scope === "mac" ? null : scope,
      };
      // How long notes stay, so the page can say when one is about to leave and what deleting does.
      const keep = store.retention.automatic ? { notes: store.retention.notesDays, deleted: store.retention.archivedDays } : {};
      return json({ notes: store.posts.list({ ...filter, limit: 200 }).map(shown), total: store.posts.count(filter), keep, ...places(store, url.searchParams.get("session") || null) });
    }
    // The person leaves a note for sessions, about one repository or the whole Mac.
    if (request.method === "POST" && path === "/api/notes") {
      const b = await body(request);
      const text = typeof b.text === "string" ? b.text.trim() : "";
      const scope = typeof b.scope === "string" && b.scope ? b.scope : null;
      const place = scope === null ? "this Mac" : places(store).places.find((p) => p.scope === scope)?.place;
      if (place === undefined) return json({ error: "Board doesn't know that place. Pick one from the list." }, 400);
      try {
        const e = newEnvelope(PERSON, undefined, undefined, store.now());
        const note = checkPost({ id: e.id, at: e.at, by: e.by, kind: "note", title: noteTitle(text), body: text, scope, place });
        const { thread } = store.posts.add(note, "page");
        return json({ note: shown(store.posts.view(thread)!) });
      } catch (error) {
        if (error instanceof PostError) return json({ error: error.message }, 400);
        throw error;
      }
    }
    return null;
  };
}

function linksCalls(store: LinksStore, viewer?: Viewer) {
  const posts = postCalls(store, viewer);
  return async (request: Request, path: string, url: URL): Promise<Response | null> => {
    const answered = await posts(request, path, url);
    if (answered) return answered;
    if (request.method === "GET" && path === "/api/links") {
      const q = query(url);
      const hits = q.text?.trim() ? search(store, q) : list(store, q);
      const words = terms(q.text ?? "");
      const counts = Object.fromEntries(VIEWS.map((v) => [v, count(store, { by: q.by, view: v })]));
      return json({
        hits: hits.map((h) => {
          if (!h.best) return h;
          const context = snippet(h.best.context, words, 160);
          return { ...h, best: { ...h.best, who: authorName(h.best.by), context,
            contextHtml: snippetMarkdown(words.length ? context : h.best.context), noteHtml: snippetMarkdown(h.best.note) } };
        }),
        counts,
        device: store.device,
      });
    }
    if (request.method === "GET" && path === "/api/link") {
      const key = url.searchParams.get("key") ?? "";
      const link = store.link(key);
      if (!link) return json({ error: "not found" }, 404);
      return json({ link, sightings: store.sightingsOf(key).slice(0, 100).map((s) => ({
        ...s, who: authorName(s.by), contextHtml: snippetMarkdown(s.context), noteHtml: snippetMarkdown(s.note),
      })) });
    }
    if (request.method === "GET" && path === "/api/stats") return json({ ...store.stats(), device: store.device });
    if (request.method === "POST" && path === "/api/save") {
      const b = await body(request);
      const s = store.save({ url: String(b.url ?? ""), note: b.note ? String(b.note) : undefined, title: b.title ? String(b.title) : undefined, by: { kind: "human", app: "oh-board" }, source: "ui" });
      return s ? json({ sighting: s, link: store.link(s.key) }) : json({ error: "That is not a web address." }, 400);
    }
    // A person opened a result. After a search, that search is recorded as a find (feedback.ts);
    // the page sends back the id it got the first time, so opening three results is one search.
    if (request.method === "POST" && path === "/api/opened") {
      const b = await body(request);
      const key = String(b.key ?? "");
      if (!store.link(key)) return json({ error: "not found" }, 404);
      const text = typeof b.query === "string" ? b.query.trim() : "";
      let id: string | undefined;
      if (text) {
        const given = typeof b.search === "string" ? getSearch(store, b.search) : null;
        const shown = Array.isArray(b.shown) ? b.shown.filter((k): k is string => typeof k === "string").slice(0, 200) : [key];
        id = given && given.by.app === PANEL.app ? given.id : recordSearch(store, { by: PANEL, command: "page", query: text, filters: filtersOf(b.filters), results: shown });
      }
      recordFeedback(store, { search: id, verdict: "opened", keys: [key], by: PANEL });
      return json({ search: id ?? null });
    }
    if (request.method === "POST" && path === "/api/mark") {
      const b = await body(request);
      const field = String(b.field ?? "") as MarkField;
      const key = String(b.key ?? "");
      if (!(MARK_FIELDS as readonly string[]).includes(field) || !store.link(key)) return json({ error: "bad mark" }, 400);
      return json({ mark: store.mark(key, field, b.value ?? null), link: store.link(key) });
    }
    return null;
  };
}

export interface ServeLinksOptions {
  port?: number;
  /** The file viewer's port; any free one by default. */
  filesPort?: number;
  /** The built page, when the program carries it (a compiled oh-board); otherwise it is built now. */
  assets?: Assets;
  /** How to keep the store current while serving (live.ts); false to serve the store as it is. */
  live?: LiveOptions | false;
}

export interface ServedLinks extends Served {
  /** What changed in the store, as it happens. */
  events: StoreEvents;
  /** Where posted files open, on a port of their own (viewer.ts). */
  files: Viewer;
  live: Live | null;
  /** Stop serving and watching, and wait for a round in progress, so the store can be closed. */
  close(): Promise<void>;
}

export async function serveLinks(store: LinksStore, options: ServeLinksOptions = {}): Promise<ServedLinks> {
  const assets = options.assets ?? (await buildUi());
  const files = serveViewer((id) => store.posts.filesOf(id), { port: options.filesPort });
  const events = new StoreEvents(store, { filesAddress: (p) => files.address(p) });
  let served: Served;
  try {
    served = serveLocal({ api: linksApi(store, events, files), assets }, { port: options.port });
  } catch (error) {
    files.stop();
    throw error;
  }
  const given = options.live === false ? null : (options.live ?? {});
  const live = given
    ? new Live(store, {
        ...given,
        onRound: (round) => {
          events.check();
          given.onRound?.(round);
        },
        onTended: (pruned) => {
          events.check();
          given.onTended?.(pruned);
        },
      })
    : null;
  return {
    ...served,
    events,
    files,
    live,
    stop() {
      served.stop();
      files.stop();
      void live?.stop();
    },
    async close() {
      served.stop();
      files.stop();
      await live?.stop();
    },
  };
}
