import { createHash } from "node:crypto";
import { canonicalize, findUrls } from "../url.ts";
import { contextAround, scrubText } from "../scrub.ts";
import type { PageText, Principal, Relation, SessionInfo, Sighting } from "../types.ts";

/** How much of a fetch summary is kept: enough to say what the page is about. */
export const PAGE_TEXT_CHARS = 1000;

export interface EntryContext {
  source: string;
  device: string;
  session: string;
  project?: string;
  at: string;
  /** Identifies the message or call within its source, so ids are stable across reads. */
  entryKey: string;
}

export interface Activity {
  kind: string;
  at: string;
  session: string;
  app: string;
}

const ANY_ADDRESS = /\bhttps?:\/\/[^\s<>"'`\\^|]+/gi;

export function sightingId(source: string, entryKey: string, relation: Relation | `page:${PageText["how"]}`, key: string): string {
  return createHash("sha256").update(`${source}\0${entryKey}\0${relation}\0${key}`).digest("hex").slice(0, 32);
}

/** Collects what extractors find in transcript entries. */
export class Collector {
  readonly sightings: Sighting[] = [];
  readonly pages: PageText[] = [];
  readonly sessions = new Map<string, SessionInfo & { authoritativeTitle?: boolean }>();
  readonly stats = new Map<string, number>();
  readonly activities: Activity[] = [];

  constructor(readonly options: { countSkipped?: boolean; activities?: boolean } = {}) {}

  count(name: string, n = 1): void {
    this.stats.set(name, (this.stats.get(name) ?? 0) + n);
  }

  /** Count addresses in content that is deliberately not indexed, for the evidence report. */
  countUrls(name: string, value: unknown): void {
    if (!this.options.countSkipped || value == null) return;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    if (!text.includes("http")) return;
    const n = text.match(ANY_ADDRESS)?.length ?? 0;
    if (n) this.count(name, n);
  }

  activity(kind: string, ctx: EntryContext, app: string): void {
    if (this.options.activities) this.activities.push({ kind, at: ctx.at, session: ctx.session, app });
  }

  touch(session: string, source: string, device: string, at: string, project?: string): void {
    const s = this.sessions.get(session);
    if (!s) {
      this.sessions.set(session, { id: session, source, device, project, firstAt: at, lastAt: at });
      return;
    }
    if (!s.firstAt || at < s.firstAt) s.firstAt = at;
    if (!s.lastAt || at > s.lastAt) s.lastAt = at;
    if (!s.project && project) s.project = project;
  }

  title(session: string, source: string, device: string, title: string, authoritative: boolean): void {
    const clean = scrubText(title.replace(/\s+/g, " ").trim()).slice(0, 120);
    if (!clean) return;
    let s = this.sessions.get(session);
    if (!s) this.sessions.set(session, (s = { id: session, source, device }));
    if (authoritative || (!s.title && !s.authoritativeTitle)) {
      s.title = clean;
      if (authoritative) s.authoritativeTitle = true;
    }
  }

  /** Record every address written in a message. */
  emitText(ctx: EntryContext, text: string, by: Principal, relation: Relation): void {
    if (!text || !text.includes("http")) return;
    const seen = new Set<string>();
    for (const found of findUrls(text)) {
      const c = canonicalize(found.raw);
      if (!c) {
        this.count("dropped:not-an-address");
        continue;
      }
      if (seen.has(c.key)) continue;
      seen.add(c.key);
      this.push(ctx, c, by, relation, found.label, contextAround(text, found.index, found.raw.length));
    }
  }

  /** Record what a tool reported about a page: the title a search gave it, or a summary of its content. */
  page(ctx: EntryContext, raw: string, how: PageText["how"], title?: string, text?: string): void {
    const c = canonicalize(raw.trim());
    if (!c || c.secret) return; // what a page behind a credential says stays out
    // Scrub before cutting, so a credential is never cut into a piece the scrubber cannot recognize.
    const clean = (s: string | undefined, max: number) => (s ? scrubText(s.slice(0, max * 4)).replace(/\s+/g, " ").trim().slice(0, max) || undefined : undefined);
    const t = clean(title, 300);
    const body = clean(text, PAGE_TEXT_CHARS);
    if (!t && !body) return;
    this.pages.push({
      id: sightingId(ctx.source, ctx.entryKey, `page:${how}`, c.key),
      key: c.key,
      at: ctx.at,
      how,
      title: t,
      text: body,
      source: ctx.source,
      session: ctx.session,
      device: ctx.device,
    });
  }

  /** Record one address an agent opened. */
  emitUrl(ctx: EntryContext, raw: string, by: Principal, relation: Relation, context?: string): void {
    const c = canonicalize(raw.trim());
    if (!c) {
      this.count("dropped:not-an-address");
      return;
    }
    this.push(ctx, c, by, relation, undefined, context ? scrubText(context) : undefined);
  }

  private push(
    ctx: EntryContext,
    c: NonNullable<ReturnType<typeof canonicalize>>,
    by: Principal,
    relation: Relation,
    label: string | undefined,
    context: string | undefined,
  ): void {
    this.sightings.push({
      id: sightingId(ctx.source, ctx.entryKey, relation, c.key),
      key: c.key,
      url: c.url,
      at: ctx.at,
      relation,
      by,
      source: ctx.source,
      session: ctx.session,
      project: ctx.project,
      device: ctx.device,
      label: label ? scrubText(label).slice(0, 300) : undefined,
      context,
      secret: c.secret,
      action: c.action,
    });
  }
}

/** Values of `url` or `href` fields anywhere in a tool input. */
export function urlFields(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) urlFields(v, out);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if ((k === "url" || k === "href") && typeof v === "string" && /^https?:\/\//i.test(v)) out.push(v);
      else if (typeof v === "object") urlFields(v, out);
    }
  }
  return out;
}

/** Every string in a tool input, for tools whose input is a message. */
export function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === "object") for (const v of Object.values(value)) strings(v, out);
  return out;
}

/** Commands that start a local web server or render a page, for the evidence report. */
export const DEV_SERVER =
  /\b(vite( dev| preview)?|next (dev|start)|bun (run )?(dev|preview)|npm run (dev|preview|start)|pnpm (dev|preview)|yarn (dev|preview)|python3? -m http\.server|npx serve|http-server|astro (dev|preview)|storybook|wrangler dev|vercel dev)\b/;
export const SCREENSHOT = /\b(agent-browser|hra-chrome|playwright|chromium)\b[^\n]*\b(screenshot|--screenshot|pdf)\b/;
