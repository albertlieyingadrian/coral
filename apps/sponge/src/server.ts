import { json, serveLocal, type Assets, type CallContext, type Served } from "@hraness/coral/serve";
import { buildUi } from "./build.ts";
import { StoreEvents, type Change } from "./events.ts";
import { getSearch, recordFeedback, recordSearch, type Filters, type Who } from "./feedback.ts";
import { Live, type LiveOptions } from "./live.ts";
import { count, list, search, snippet, terms, VIEWS, type Query, type View } from "./search.ts";
import { MARK_FIELDS, authorName, type LinksStore, type MarkField } from "./store.ts";

function filtersOf(value: unknown): Filters {
  const f = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const view = typeof f.view === "string" && (VIEWS as readonly string[]).includes(f.view) ? (f.view as View) : undefined;
  const by = f.by === "human" || f.by === "agent" || f.by === "automation" ? f.by : undefined;
  const kinds = Array.isArray(f.kinds) ? f.kinds.filter((k): k is string => typeof k === "string").slice(0, 20) : undefined;
  return { view, by, kinds };
}

/** A person in the panel; the page cannot tell which session it sits under. */
const PANEL: Who = { kind: "human", app: "panel" };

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
 * The page's stream of changes (server-sent events). It sends `change` with what changed and how
 * many posts wait for the person, and nothing else: no timer runs for a page that is open and idle.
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
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

/** The page's calls. With `events`, it also serves the stream of changes and reports its own writes. */
export function linksApi(store: LinksStore, events?: StoreEvents) {
  const handle = linksCalls(store);
  return async (request: Request, path: string, url: URL, context?: CallContext): Promise<Response | null> => {
    if (events && request.method === "GET" && path === "/api/events") return changeStream(events, request, context);
    try {
      return await handle(request, path, url);
    } finally {
      if (events && request.method !== "GET" && request.method !== "HEAD") events.check();
    }
  };
}

function linksCalls(store: LinksStore) {
  return async (request: Request, path: string, url: URL): Promise<Response | null> => {
    if (request.method === "GET" && path === "/api/links") {
      const q = query(url);
      const hits = q.text?.trim() ? search(store, q) : list(store, q);
      const words = terms(q.text ?? "");
      const counts = Object.fromEntries(VIEWS.map((v) => [v, count(store, { by: q.by, view: v })]));
      return json({
        hits: hits.map((h) => ({ ...h, best: h.best && { ...h.best, who: authorName(h.best.by), context: snippet(h.best.context, words, 160) } })),
        counts,
        device: store.device,
      });
    }
    if (request.method === "GET" && path === "/api/link") {
      const key = url.searchParams.get("key") ?? "";
      const link = store.link(key);
      if (!link) return json({ error: "not found" }, 404);
      return json({ link, sightings: store.sightingsOf(key).slice(0, 100).map((s) => ({ ...s, who: authorName(s.by) })) });
    }
    if (request.method === "GET" && path === "/api/stats") return json({ ...store.stats(), device: store.device });
    if (request.method === "POST" && path === "/api/save") {
      const b = await body(request);
      const s = store.save({ url: String(b.url ?? ""), note: b.note ? String(b.note) : undefined, title: b.title ? String(b.title) : undefined, by: { kind: "human", app: "oh-sponge" }, source: "ui" });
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
  /** The built page, when the program carries it (a compiled oh-sponge); otherwise it is built now. */
  assets?: Assets;
  /** How to keep the store current while serving (live.ts); false to serve the store as it is. */
  live?: LiveOptions | false;
}

export interface ServedLinks extends Served {
  /** What changed in the store, as it happens. */
  events: StoreEvents;
  live: Live | null;
  /** Stop serving and watching, and wait for a round in progress, so the store can be closed. */
  close(): Promise<void>;
}

export async function serveLinks(store: LinksStore, options: ServeLinksOptions = {}): Promise<ServedLinks> {
  const assets = options.assets ?? (await buildUi());
  const events = new StoreEvents(store);
  const served = serveLocal({ api: linksApi(store, events), assets }, { port: options.port });
  const given = options.live === false ? null : (options.live ?? {});
  const live = given
    ? new Live(store, {
        ...given,
        onRound: (round) => {
          events.check();
          given.onRound?.(round);
        },
      })
    : null;
  return {
    ...served,
    events,
    live,
    stop() {
      served.stop();
      void live?.stop();
    },
    async close() {
      served.stop();
      await live?.stop();
    },
  };
}
