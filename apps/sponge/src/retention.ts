/**
 * How long Board keeps what it reads.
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
 */
import type { Principal, Relation } from "./types.ts";
import { canonicalize, classify, noiseReason, type Owner } from "./url.ts";

export type Tier = "keep" | "work" | "research";
export const TIERS: readonly Tier[] = ["keep", "work", "research"];

export interface Retention {
  /** Apply these limits in the background. The prune command can also apply them on request. */
  automatic: boolean;
  /** Days to keep the owner's own work and other noise. */
  workDays: number;
  /** Days to keep what agents mentioned or opened without sending it to a person. */
  researchDays: number;
  /** Days a note stays unless it is pinned (posts.ts). */
  notesDays: number;
  /** Days an archived post stays before it leaves. */
  archivedDays: number;
  /** Days a post's files stay after they were last opened, or posted when never opened, unless pinned. */
  filesDays: number;
  /** Days an earlier version of a named post keeps its files once a newer one arrives. */
  versionDays: number;
  /** Megabytes all posts' files may take together; the least recently opened leave first. */
  filesMB: number;
}

export const DEFAULT_RETENTION: Retention = { automatic: false, workDays: 14, researchDays: 30, notesDays: 90, archivedDays: 30, filesDays: 30, versionDays: 7, filesMB: 500 };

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
  if (raw && typeof raw === "object") {
    out.automatic = (raw as Record<string, unknown>).automatic === true;
    for (const name of Object.keys(out) as (keyof Retention)[]) {
      if (name === "automatic") continue;
      const v = (raw as Record<string, unknown>)[name];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[name] = v;
    }
  }
  return out;
}
