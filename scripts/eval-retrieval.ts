#!/usr/bin/env bun
/**
 * Held-out known-item retrieval on the owner's own Sponge store. Prints aggregates only.
 *
 * For a link seen in two or more sessions, take a later sighting as "the moment someone looks
 * for it". Build a short query from the words written around the link at that moment (never
 * words of the address itself), then search as of just before that moment, with that session
 * left out. A hit means earlier sessions alone were enough to find it.
 *
 * Compared:
 *   ranked  — the shipped ranking (text match plus person/sessions/recency boosts, as known then)
 *   bm25    — text match alone
 *   recency — no search: scroll back through every link by when it was last seen
 *
 * Usage: bun scripts/eval-retrieval.ts --db COPY [--sample 800] [--seed 7] [--out FILE]
 *
 * Opening a store can upgrade it and prune it, so run this on a copy, never on the store in use.
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../apps/sponge/src/config.ts";
import { search, terms } from "../apps/sponge/src/search.ts";
import { LinksStore, READING_LIST, addressWords } from "../apps/sponge/src/store.ts";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    sample: { type: "string", default: "800" },
    seed: { type: "string", default: "7" },
    out: { type: "string" },
  },
});

const STOP = new Set(
  "the a an and or but if then than that this these those with from into onto for of on in at by to as is are was were be been being it its it's i you we they he she them our your their my me us do does did done have has had not no yes can could should would will just also more most very much many some any all each every other such only own same so too about over under again further once here there when where why how what which who whom whose while during before after above below up down out off use using used make made see look like get got let lets need needs want please thanks thank okay ok sure right now new one two three first next last via per etc http https www com org net io html".split(" "),
);

function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

if (!values.db) {
  console.error("Pass --db with a copy of a Sponge store: opening a store can upgrade and prune it.");
  process.exit(2);
}
const store = new LinksStore(values.db, loadConfig().owner);
const db = store.db;
db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.vocab USING fts5vocab(main, 'sightings_fts', 'row')");
const df = (word: string) => (db.query("SELECT doc FROM temp.vocab WHERE term = ?").get(word) as { doc: number } | null)?.doc ?? 0;

interface Target {
  key: string;
  url: string;
  at: string;
  session: string;
  context: string;
  reading: boolean;
  human: boolean;
}

// For every link in 2+ sessions, its latest top-level sighting with enough words around it,
// provided an earlier sighting exists in another session.
const rows = db
  .query(
    `SELECT l.key, l.url, (${READING_LIST}) AS reading, l.human_sent > 0 AS human
     FROM links l WHERE l.sessions >= 2`,
  )
  .all() as { key: string; url: string; reading: number; human: number }[];

const targets: Target[] = [];
for (const r of rows) {
  const sightings = db
    .query(
      `SELECT at, session, context, by_json FROM sightings WHERE key = ? AND session IS NOT NULL AND context IS NOT NULL ORDER BY at DESC`,
    )
    .all(r.key) as { at: string; session: string; context: string; by_json: string }[];
  for (const s of sightings) {
    const by = JSON.parse(s.by_json);
    if (by.subagent || by.via === "subagent-brief" || s.context.length < 60) continue;
    const earlier = db.query("SELECT 1 FROM sightings WHERE key = ? AND at < ? AND session != ? LIMIT 1").get(r.key, s.at, s.session);
    if (earlier) targets.push({ key: r.key, url: r.url, at: s.at, session: s.session, context: s.context, reading: !!r.reading, human: !!r.human });
    break;
  }
}

function queryWords(t: Target): string[] {
  const address = new Set(terms(addressWords(t.url)));
  const text = t.context.replace(/\bhttps?:\/\/\S+/g, " ");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (w.length < 3 || /^\d+$/.test(w) || STOP.has(w) || address.has(w) || seen.has(w)) continue;
    seen.add(w);
    out.push(w);
  }
  return out;
}

function recencyRank(t: Target): number {
  const mine = db
    .query("SELECT max(at) AS last FROM sightings WHERE key = ? AND at < ? AND (session IS NULL OR session != ?)")
    .get(t.key, t.at, t.session) as { last: string | null };
  if (!mine.last) return Infinity;
  const ahead = db
    .query(
      `SELECT count(*) AS n FROM (SELECT key, max(at) AS last FROM sightings WHERE at < ? AND (session IS NULL OR session != ?) GROUP BY key) WHERE last > ?`,
    )
    .get(t.at, t.session, mine.last) as { n: number };
  return ahead.n + 1;
}

const rank = (text: string, t: Target, textOnly: boolean) => {
  const hits = search(store, { text, until: t.at, excludeSession: t.session, textOnly, limit: 100 });
  const i = hits.findIndex((h) => h.link.key === t.key);
  return i === -1 ? Infinity : i + 1;
};

function summarize(ranks: number[]) {
  const n = ranks.length;
  const at = (k: number) => (n ? ranks.filter((r) => r <= k).length / n : 0);
  const mrr = n ? ranks.reduce((s, r) => s + (Number.isFinite(r) && r <= 100 ? 1 / r : 0), 0) / n : 0;
  return { n, "recall@1": +at(1).toFixed(3), "recall@5": +at(5).toFixed(3), "recall@10": +at(10).toFixed(3), mrr: +mrr.toFixed(3) };
}

const random = rng(Number(values.seed));
const sampleSize = Number(values.sample);
const shuffled = [...targets].sort(() => random() - 0.5);
const results: Record<string, Record<string, number[]>> = {};
const add = (population: string, method: string, r: number) => (((results[population] ??= {})[method] ??= []).push(r));
let skipped = 0;

const started = performance.now();
for (const t of shuffled.slice(0, sampleSize)) {
  const words = queryWords(t);
  if (words.length < 3) {
    skipped++;
    continue;
  }
  // Two ways a person might remember a link: its most distinctive words, or any three words of the conversation.
  const distinctive = words
    .map((w) => ({ w, df: df(w) }))
    .filter((x) => x.df >= 2)
    .sort((a, b) => a.df - b.df)
    .slice(0, 3)
    .map((x) => x.w);
  const any = [...words].sort(() => random() - 0.5).slice(0, 3);
  const recency = recencyRank(t);
  const populations = ["all", ...(t.reading ? ["reading list"] : []), ...(t.human ? ["sent by the person"] : [])];
  for (const population of populations) {
    add(population, "recency (no search)", recency);
    if (distinctive.length === 3) {
      add(population, "distinctive words · ranked", rank(distinctive.join(" "), t, false));
      add(population, "distinctive words · bm25 only", rank(distinctive.join(" "), t, true));
    }
    add(population, "any 3 words · ranked", rank(any.join(" "), t, false));
    add(population, "any 3 words · bm25 only", rank(any.join(" "), t, true));
  }
}

const report = {
  generated: new Date().toISOString(),
  method:
    "Known-item retrieval, held out: for links seen in 2+ sessions, query from the words around the link's latest top-level sighting (address words removed), searching only sightings before that moment and outside that session.",
  eligibleLinks: targets.length,
  sampled: Math.min(sampleSize, targets.length),
  skippedFewWords: skipped,
  seconds: +((performance.now() - started) / 1000).toFixed(1),
  results: Object.fromEntries(Object.entries(results).map(([p, m]) => [p, Object.fromEntries(Object.entries(m).map(([k, r]) => [k, summarize(r)]))])),
};
store.close();
if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
