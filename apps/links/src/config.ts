import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RETENTION, parseRetention, type Retention } from "./retention.ts";
import type { Owner } from "./url.ts";

export interface LinksConfig {
  /** Whose GitHub accounts and sites count as the owner's own work. */
  owner: Owner;
  /** How far back a first index reads transcripts. */
  backfillDays: number;
  /** How long each kind of sighting is kept (see retention.ts). */
  retention: Retention;
}

export const CONFIG_PATH = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "oh", "links.json");

export function loadConfig(path = process.env.OH_LINKS_CONFIG ?? CONFIG_PATH): LinksConfig {
  const fallback: LinksConfig = { owner: { github: [], sites: [] }, backfillDays: 60, retention: { ...DEFAULT_RETENTION } };
  if (!existsSync(path)) return fallback;
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return {
    owner: {
      github: Array.isArray(raw?.owner?.github) ? raw.owner.github.map(String) : [],
      sites: Array.isArray(raw?.owner?.sites) ? raw.owner.sites.map((s: unknown) => String(s).toLowerCase().replace(/^www\./, "")) : [],
    },
    backfillDays: Number.isFinite(raw?.backfillDays) ? Number(raw.backfillDays) : 60,
    retention: parseRetention(raw?.retention),
  };
}
