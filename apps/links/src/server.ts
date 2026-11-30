import { json, serveLocal, type Served } from "@hraness/coral/serve";
import { buildUi } from "./build.ts";
import { indexTranscripts, type IndexOptions } from "./indexer.ts";
import { count, list, search, snippet, terms, VIEWS, type Query, type View } from "./search.ts";
import { MARK_FIELDS, authorName, type LinksStore, type MarkField } from "./store.ts";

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
      const s = store.save({ url: String(b.url ?? ""), note: b.note ? String(b.note) : undefined, title: b.title ? String(b.title) : undefined, by: { kind: "human", app: "oh-links" }, source: "ui" });
      return s ? json({ sighting: s, link: store.link(s.key) }) : json({ error: "That is not a web address." }, 400);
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
  /** Read new transcript lines this often while serving. */
  indexEveryMs?: number;
  index?: IndexOptions;
}

export async function serveLinks(store: LinksStore, options: ServeLinksOptions = {}): Promise<Served & { stopIndexing(): void }> {
  const assets = await buildUi();
  const served = serveLocal({ api: linksApi(store), assets }, { port: options.port });
  let running = false;
  let stopped = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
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
