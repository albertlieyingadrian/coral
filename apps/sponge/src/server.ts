import { json, serveLocal, type Assets, type Served } from "@hraness/coral/serve";
import { buildUi } from "./build.ts";
import { getSearch, recordFeedback, recordSearch, type Filters, type Who } from "./feedback.ts";
import { indexTranscripts, type IndexOptions } from "./indexer.ts";
import { takeIn } from "./records.ts";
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

export function linksApi(store: LinksStore) {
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
  /** Read new transcript lines this often while serving. */
  indexEveryMs?: number;
  index?: IndexOptions;
  /** The folders where sessions that may not write the store leave their records (records.ts); taken in on the same beat. */
  drop?: string[];
}

export async function serveLinks(store: LinksStore, options: ServeLinksOptions = {}): Promise<Served & { stopIndexing(): void }> {
  const assets = options.assets ?? (await buildUi());
  const served = serveLocal({ api: linksApi(store), assets }, { port: options.port });
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      if (options.drop) takeIn(store, options.drop);
    } catch (error) {
      console.error("take in:", error instanceof Error ? error.message : error);
    }
    try {
      await indexTranscripts(store, { budgetMs: 4000, ...options.index });
    } catch (error) {
      console.error("index:", error instanceof Error ? error.message : error);
    } finally {
      running = false;
    }
  };
  const timer = options.indexEveryMs === 0 ? undefined : setInterval(tick, options.indexEveryMs ?? 20_000);
  if (options.indexEveryMs !== 0) void tick();
  return {
    ...served,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      served.stop();
    },
    stopIndexing() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
