/**
 * Evidence for the Sponge design: what addresses already pass through this Mac's agent
 * transcripts, who wrote them, how often they come back, and how much of it is work noise.
 *
 * Output is aggregates only: counts, kinds, model families and public hosts. It never prints
 * or writes an address, message text, session title, project path or private host.
 *
 *   bun scripts/mine.ts [--days 60] [--out docs/evidence/links-evidence.json]
 */
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { loadConfig } from "../apps/sponge/src/config.ts";
import { Collector } from "../apps/sponge/src/extract/collect.ts";
import { claudeEntry, claudeLineWanted } from "../apps/sponge/src/extract/claude.ts";
import { codexEntry, codexLineWanted, type CodexState } from "../apps/sponge/src/extract/codex.ts";
import { readLines } from "../apps/sponge/src/extract/lines.ts";
import { discoverRoots, listTranscripts } from "../apps/sponge/src/roots.ts";
import { canonicalize, classify, noiseReason } from "../apps/sponge/src/url.ts";

const { values } = parseArgs({ options: { days: { type: "string", default: "60" }, out: { type: "string" } } });
const days = Number(values.days);
const sinceMs = Date.now() - days * 864e5;
const since = new Date(sinceMs).toISOString();
const config = loadConfig();
const started = performance.now();

const c = new Collector({ countSkipped: true, activities: true });
let files = 0;
let bytes = 0;
let parsed = 0;
const roots = discoverRoots();
for (const root of roots) {
  for (const f of listTranscripts(root, sinceMs)) {
    files++;
    bytes += f.size;
    const state: CodexState = {};
    for await (const line of readLines(f.path)) {
      const wanted = root.kind === "claude" ? claudeLineWanted(line.bytes, true) : codexLineWanted(line.bytes, true);
      if (!wanted) continue;
      let e: unknown;
      try {
        e = JSON.parse(line.bytes.toString("utf8"));
      } catch {
        c.count("unparsed-lines");
        continue;
      }
      parsed++;
      if (root.kind === "claude") claudeEntry(e, { sidechain: f.sidechain }, c, "this-mac");
      else codexEntry(e, state, c, "this-mac");
    }
  }
}
const scanSeconds = (performance.now() - started) / 1000;

const sightings = c.sightings.filter((s) => s.at >= since);
const inc = (m: Record<string, number>, k: string, n = 1) => (m[k] = (m[k] ?? 0) + n);
const family = (model?: string) =>
  !model ? "unknown" : model.replace(/^claude-(opus|sonnet|haiku|fable)-.*/, "claude-$1").replace(/^(gpt-\d+(\.\d+)?)(-.*)?$/, "$1").replace(/-\d{8}$/, "");

// Sightings by who and how.
const byWho: Record<string, number> = {};
const byVia: Record<string, number> = {};
const byModel: Record<string, number> = {};
for (const s of sightings) {
  inc(byWho, `${s.by.kind}/${s.relation}/${s.by.app ?? s.source}${s.by.subagent ? "/subagent" : ""}`);
  if (s.by.via) inc(byVia, `${s.by.kind}/${s.by.via}`);
  if (s.by.kind === "agent") inc(byModel, family(s.by.model));
}

// Links: one per canonical key.
interface Agg {
  sessions: Set<string>;
  humanSessions: Set<string>;
  humanSentAt: string[];
  kinds: Set<string>;
  relations: Set<string>;
  first: string;
  last: string;
  secret: boolean;
  url: string;
}
const links = new Map<string, Agg>();
for (const s of sightings) {
  let a = links.get(s.key);
  if (!a) links.set(s.key, (a = { sessions: new Set(), humanSessions: new Set(), humanSentAt: [], kinds: new Set(), relations: new Set(), first: s.at, last: s.at, secret: false, url: s.url }));
  if (s.session) a.sessions.add(s.session);
  a.kinds.add(s.by.kind);
  a.relations.add(s.relation);
  if (s.by.kind === "human" && s.relation === "sent") {
    if (s.session) a.humanSessions.add(s.session);
    a.humanSentAt.push(s.at);
  }
  if (s.at < a.first) a.first = s.at;
  if (s.at > a.last) a.last = s.at;
  a.secret ||= s.secret;
}

const kinds: Record<string, number> = {};
const noise: Record<string, number> = {};
const humanKinds: Record<string, number> = {};
const humanNoise: Record<string, number> = {};
const hosts: Record<string, number> = {};
let humanLinks = 0;
let agentOnly = 0;
let multiSession = 0;
let fivePlus = 0;
let humanResent = 0;
const humanGapsDays: number[] = [];
let humanLaterSeenByAgent = 0;
let secretLinks = 0;
for (const [, a] of links) {
  const canon = canonicalize(a.url);
  if (!canon) continue;
  const k = classify(canon, config.owner);
  const reason = noiseReason(k, canon);
  inc(kinds, k.own ? `${k.kind} (own)` : k.kind);
  inc(noise, reason ?? "shown");
  if (a.secret) secretLinks++;
  if (!reason && !k.own && k.kind !== "local") inc(hosts, canon.host);
  if (a.sessions.size >= 2) multiSession++;
  if (a.sessions.size >= 5) fivePlus++;
  if (!a.kinds.has("human")) agentOnly++;
  if (a.humanSentAt.length) {
    humanLinks++;
    inc(humanKinds, k.own ? `${k.kind} (own)` : k.kind);
    inc(humanNoise, reason ?? "shown");
    if (a.humanSessions.size >= 2) {
      humanResent++;
      const sorted = [...a.humanSentAt].sort();
      humanGapsDays.push((Date.parse(sorted.at(-1)!) - Date.parse(sorted[0]!)) / 864e5);
    }
    if (a.last > a.humanSentAt.sort()[0]! && a.sessions.size > a.humanSessions.size) humanLaterSeenByAgent++;
  }
}

// Per day, distinct links by who wrote them.
const perDay: Record<string, Record<string, Set<string>>> = {};
for (const s of sightings) {
  const day = s.at.slice(0, 10);
  const d = (perDay[day] ??= {});
  (d[s.by.kind] ??= new Set()).add(s.key);
  (d.all ??= new Set()).add(s.key);
  if (s.by.kind === "human" && s.relation === "sent") (d.humanSent ??= new Set()).add(s.key);
}
const daily = Object.keys(perDay)
  .sort()
  .map((day) => ({ day, ...Object.fromEntries(Object.entries(perDay[day]!).map(([k, v]) => [k, v.size])) }));

const activities: Record<string, { count: number; sessions: number; byApp: Record<string, number> }> = {};
const activitySessions: Record<string, Set<string>> = {};
for (const a of c.activities) {
  if (a.at < since) continue;
  const r = (activities[a.kind] ??= { count: 0, sessions: 0, byApp: {} });
  r.count++;
  inc(r.byApp, a.app);
  (activitySessions[a.kind] ??= new Set()).add(a.session);
}
for (const [k, s] of Object.entries(activitySessions)) activities[k]!.sessions = s.size;

const sessionsWithLinks = new Set(sightings.map((s) => `${s.source}:${s.session}`));
const sessionsBySource: Record<string, number> = {};
for (const s of c.sessions.values()) if (s.lastAt && s.lastAt >= since) inc(sessionsBySource, s.source);
const projects = new Set(sightings.map((s) => s.project).filter(Boolean)).size;
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null);
const skipped = Object.fromEntries([...c.stats].filter(([k]) => k.startsWith("skipped:")).sort((a, b) => b[1] - a[1]));
const indexedOccurrences = sightings.length;
const skippedOccurrences = Object.values(skipped).reduce((a, b) => a + b, 0);

const report = {
  generated: new Date().toISOString(),
  window: { days, since },
  scan: { roots: roots.length, files, gigabytes: +(bytes / 1e9).toFixed(2), parsedLines: parsed, seconds: +scanSeconds.toFixed(1) },
  sessions: { active: sessionsBySource, withLinks: sessionsWithLinks.size, projectsWithLinks: projects },
  sightings: { total: sightings.length, byWho, byVia, agentModelFamilies: byModel },
  links: {
    distinct: links.size,
    withHumanSend: humanLinks,
    agentOrAutomationOnly: agentOnly,
    inTwoOrMoreSessions: multiSession,
    inFiveOrMoreSessions: fivePlus,
    humanSentInTwoOrMoreSessions: humanResent,
    humanResendMedianGapDays: median(humanGapsDays),
    humanSentLaterSeenInOtherSessions: humanLaterSeenByAgent,
    carriedCredential: secretLinks,
    kinds: Object.fromEntries(Object.entries(kinds).sort((a, b) => b[1] - a[1])),
    defaultFilter: Object.fromEntries(Object.entries(noise).sort((a, b) => b[1] - a[1])),
    humanSentKinds: Object.fromEntries(Object.entries(humanKinds).sort((a, b) => b[1] - a[1])),
    humanSentDefaultFilter: Object.fromEntries(Object.entries(humanNoise).sort((a, b) => b[1] - a[1])),
    // How concentrated public addresses are, without naming which sites the owner uses.
    publicHosts: (() => {
      const counts = Object.values(hosts).sort((a, b) => b - a);
      const total = counts.reduce((x, y) => x + y, 0);
      const share = (n: number) => +(counts.slice(0, n).reduce((x, y) => x + y, 0) / (total || 1)).toFixed(3);
      return { distinct: counts.length, sightings: total, top1Share: share(1), top10Share: share(10), top25Share: share(25) };
    })(),
  },
  notIndexed: { addressOccurrences: skippedOccurrences, versusIndexedSightings: indexedOccurrences, byPlace: skipped, droppedNotAnAddress: c.stats.get("dropped:not-an-address") ?? 0 },
  visualWork: Object.fromEntries(Object.entries(activities).sort((a, b) => b[1].count - a[1].count)),
  daily,
};

if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n");
const { daily: _d, ...summary } = report;
console.log(JSON.stringify(summary, null, 2));
