/**
 * How long Links keeps what it reads.
 *
 * Every sighting gets a tier from the sighting alone (who wrote it, how, and what kind of address
 * it names), never from other rows. So each device, each rebuild and each merge keeps the same
 * rows, and reading a transcript again never brings back what the rules let go.
 *
 * - keep: anything saved, what a person sent, and what an agent sent a person directly.
 *   Kept for good, unless it is work noise.
 * - work: the owner's own work and other noise: their pull requests, issues, commits and repos,
 *   CI runs, previews, dashboards, their own sites, local servers, and addresses that carried a
 *   credential. Kept two weeks, even when a person sent it; saving one keeps it. (The Usage
 *   ledger keeps every pull request's history for a year, by repository and number.)
 * - research: everything else agents mentioned or opened, what subagents found, and what
 *   automations posted. Kept 30 days, about as long as Claude Code keeps the transcript it came
 *   from.
 *
 * What tools said about a page (`pages`) lasts while the page has sightings. Past the research
 * window only the newest fetch summary and the newest search title of each page stay, and text
 * about an address that nothing mentions goes after two days.
 */
import type { Principal, Relation } from "./types.ts";
import { canonicalize, classify, noiseReason, type Owner } from "./url.ts";

export type Tier = "keep" | "work" | "research";
export const TIERS: readonly Tier[] = ["keep", "work", "research"];

export interface Retention {
  /** Days to keep the owner's own work and other noise. */
  workDays: number;
  /** Days to keep what agents mentioned or opened without sending it to a person. */
  researchDays: number;
  /** Days to keep what a tool said about an address that nothing else mentions. */
  pageDays: number;
}

export const DEFAULT_RETENTION: Retention = { workDays: 14, researchDays: 30, pageDays: 2 };

const DAY = 864e5;

export function tier(s: { url: string; relation: Relation; by: Principal; secret: boolean }, owner: Owner): Tier {
  if (s.relation === "saved") return "keep";
  const c = canonicalize(s.url);
  if (!c) return "work";
  if (noiseReason(classify(c, owner), { secret: s.secret || c.secret })) return "work";
  if (s.by.kind === "human") return "keep";
  if (s.by.kind === "agent" && !s.by.subagent && s.relation === "sent") return "keep";
  return "research";
}

export function tierDays(t: Tier, r: Retention): number | null {
  return t === "keep" ? null : t === "work" ? r.workDays : r.researchDays;
}

/** The ISO time before which a sighting of `days` is no longer kept. */
export function cutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * DAY).toISOString();
}

/** When a sighting of this tier stops being kept; null when it is kept for good. */
export function expiresAt(t: Tier, at: string, r: Retention): Date | null {
  const days = tierDays(t, r);
  return days === null ? null : new Date(Date.parse(at) + days * DAY);
}

export function expired(t: Tier, at: string, r: Retention, now: Date): boolean {
  const days = tierDays(t, r);
  return days !== null && at < cutoff(now, days);
}

/** Read `retention` from the config file, keeping defaults for anything missing or not a positive number. */
export function parseRetention(raw: unknown): Retention {
  const out = { ...DEFAULT_RETENTION };
  if (raw && typeof raw === "object")
    for (const name of Object.keys(out) as (keyof Retention)[]) {
      const v = (raw as Record<string, unknown>)[name];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[name] = v;
    }
  return out;
}
