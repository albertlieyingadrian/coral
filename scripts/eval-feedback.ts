#!/usr/bin/env bun
/**
 * Replay judged searches against the current ranking. Prints aggregates only.
 *
 * Agents and people say which result of a search helped, or that none did and where the answer
 * was (apps/sponge/src/feedback.ts). For each such search whose answer Sponge already had, run the
 * same words and filters again as of the search's time, with the code as it is now, and see where
 * the wanted link lands. Compare with where it was when the search ran. A ranking change should
 * move misses up without moving what already helped down.
 *
 * Usage: bun scripts/eval-feedback.ts --db COPY [--out FILE]
 *
 * Opening a store can upgrade it and prune it, so run this on a copy, never on the store in use.
 */
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DB_PATH } from "../apps/sponge/src/cli.ts";
import { loadConfig } from "../apps/sponge/src/config.ts";
import { getSearch } from "../apps/sponge/src/feedback.ts";
import { search } from "../apps/sponge/src/search.ts";
import { LinksStore } from "../apps/sponge/src/store.ts";

const { values } = parseArgs({ options: { db: { type: "string" }, out: { type: "string" } } });
if (!values.db) {
  console.error("Pass --db with a copy of a Sponge store: opening a store can upgrade and prune it.");
  process.exit(2);
}
if (existsSync(DB_PATH) && existsSync(values.db) && realpathSync(values.db) === realpathSync(DB_PATH)) {
  console.error("That is the store in use. Copy it first (sqlite3 … 'VACUUM INTO …') and pass the copy.");
  process.exit(2);
}

const store = new LinksStore(values.db, loadConfig().owner);
const rows = store.db
  .query("SELECT search, verdict, keys, found_key, found_seen, found_rank FROM feedback WHERE search IS NOT NULL AND verdict IN ('helped', 'missed') ORDER BY at")
  .all() as { search: string; verdict: "helped" | "missed"; keys: string; found_key: string | null; found_seen: string | null; found_rank: number | null }[];

interface Case {
  verdict: "helped" | "missed";
  then: number | null;
  now: number | null;
}
const cases: Case[] = [];
let skipped = 0;
const seen = new Set<string>();
for (const r of rows) {
  const s = getSearch(store, r.search);
  const wanted = r.verdict === "helped" ? (JSON.parse(r.keys) as string[]) : r.found_seen && r.found_key ? [r.found_key] : [];
  if (!s || !wanted.length || s.command === "recent" || !s.query.trim()) {
    skipped++;
    continue;
  }
  const hits = search(store, { ...s.filters, text: s.query, until: s.at, limit: 200 }).map((h) => h.link.key);
  for (const key of wanted) {
    if (seen.has(`${s.id} ${key}`)) continue;
    seen.add(`${s.id} ${key}`);
    const shown = s.results.indexOf(key);
    const now = hits.indexOf(key);
    cases.push({ verdict: r.verdict, then: shown >= 0 ? shown + 1 : r.found_rank, now: now >= 0 ? now + 1 : null });
  }
}

const within = (rank: number | null, k: number) => rank !== null && rank <= k;
const rr = (rank: number | null) => (rank ? 1 / rank : 0);
function summary(list: Case[]) {
  const n = list.length;
  const rate = (pick: (c: Case) => boolean) => (n ? Number((list.filter(pick).length / n).toFixed(3)) : null);
  return {
    n,
    top1: { then: rate((c) => within(c.then, 1)), now: rate((c) => within(c.now, 1)) },
    top3: { then: rate((c) => within(c.then, 3)), now: rate((c) => within(c.now, 3)) },
    top10: { then: rate((c) => within(c.then, 10)), now: rate((c) => within(c.now, 10)) },
    mrr: { then: n ? Number((list.reduce((a, c) => a + rr(c.then), 0) / n).toFixed(3)) : null, now: n ? Number((list.reduce((a, c) => a + rr(c.now), 0) / n).toFixed(3)) : null },
    moved: {
      up: list.filter((c) => rr(c.now) > rr(c.then)).length,
      down: list.filter((c) => rr(c.now) < rr(c.then)).length,
      same: list.filter((c) => rr(c.now) === rr(c.then)).length,
    },
  };
}

const result = {
  note: "Judged searches replayed as of their own time with the current ranking. Counts only.",
  feedback: rows.length,
  skipped,
  helped: summary(cases.filter((c) => c.verdict === "helped")),
  missedButInSponge: summary(cases.filter((c) => c.verdict === "missed")),
};
store.close();
const text = JSON.stringify(result, null, 2);
if (values.out) writeFileSync(values.out, text + "\n");
console.log(text);
