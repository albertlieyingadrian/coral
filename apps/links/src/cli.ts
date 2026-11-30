#!/usr/bin/env bun
/**
 * oh-links: the reading list every session on this Mac shares.
 */
import { createReadStream, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { loadConfig } from "./config.ts";
import { indexTranscripts } from "./indexer.ts";
import { count, list, search, snippet, terms, VIEWS, type Hit, type Query, type View } from "./search.ts";
import { LinksStore, authorName } from "./store.ts";
import type { Principal } from "./types.ts";
import { canonicalize } from "./url.ts";

export const DB_PATH = process.env.OH_LINKS_DB ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "oh", "links", "links.sqlite");

const HELP = `oh-links — one reading list for every session on this Mac: the links people
and agents sent, opened and saved, with who, when and what was said around them.

  oh-links search WORDS…       Find links by title, address or the conversation around them
  oh-links recent              The reading list, newest first
  oh-links show URL            Who sent or opened one link, when, and what was said
  oh-links add URL             Save a link   [--note TEXT] [--title TEXT] [--by human]
  oh-links archive URL         Take a link off the reading list (unarchive URL puts it back)
  oh-links rename URL TITLE    Give a link a better title
  oh-links index               Read new transcript lines now   [--all] [--rebuild-derived]
  oh-links serve               Start the reading-list page on 127.0.0.1   [--port N] [--json]
  oh-links prune               Drop what the retention rules no longer keep   [--dry-run]
  oh-links stats | export [FILE] | import FILE

Filters for search and recent:
  --by human|agent|automation  Only links a person / an agent / an automation sent, saved or opened
  --view reading|visited|work|saved|archived|all
                               reading: sent or saved, without your own work (default for recent);
                               visited: pages agents opened; work: your PRs, CI, previews,
                               dashboards; all: everything
  --kind web,docs,paper,video,post,discussion,repo,pr,issue,code,package,…
  --site HOST    --since 7d|24h|2026-11-01    --limit N (search 10, recent 25)    --json

search and recent read new transcript lines first (up to about 2 seconds); --no-index skips that.

What is kept (change the days under "retention" in ~/.config/oh/links.json):
  for good   anything saved, what you sent, and what agents sent you
  14 days    your own work and other noise: your PRs, CI, previews, dashboards, your sites,
             local servers, even when you sent them (save one to keep it)
  30 days    everything else agents mentioned or opened, and what subagents found
`;

function since(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const m = /^(\d+)\s*([hdwm])$/.exec(value.trim());
  if (m) return new Date(Date.now() - Number(m[1]) * { h: 36e5, d: 864e5, w: 6048e5, m: 2592e6 }[m[2] as "h" | "d" | "w" | "m"]).toISOString();
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new Error(`--since takes 7d, 24h, 2w or a date, not ${value}`);
  return new Date(t).toISOString();
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return iso.slice(0, 10);
}

const VERB = { sent: "sent", visited: "opened", mentioned: "mentioned", saved: "saved" } as const;

/** "16d ago (Nov 14, 10:21)": relative for reading, and exact so two times on one day can be told apart. */
export function when(iso: string, now = Date.now()): string {
  const d = new Date(iso);
  return `${ago(iso, now)} (${d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })})`;
}

/** Who is running this command: the person at a terminal, or an agent in a session. */
export function caller(env = process.env): { by: Principal; session?: string } {
  if (env.CLAUDECODE === "1" || env.CLAUDE_CODE_SESSION_ID) return { by: { kind: "agent", provider: "anthropic", app: "claude-code" }, session: env.CLAUDE_CODE_SESSION_ID };
  if (env.CODEX_THREAD_ID || env.CODEX_SANDBOX || env.CODEX_SESSION_ID) return { by: { kind: "agent", provider: "openai", app: "codex" }, session: env.CODEX_THREAD_ID ?? env.CODEX_SESSION_ID };
  return { by: { kind: "human", app: "oh-links" } };
}

export function formatHit(h: Hit, i: number, words: string[] = []): string {
  const l = h.link;
  const lines = [`${i}. ${h.title}`, `   ${l.url}`];
  const meta: string[] = [l.own ? `${l.kind} (yours)` : l.kind, l.host];
  if (h.best) {
    const who = authorName(h.best.by);
    meta.push(`${who === "You" ? "you" : who} ${VERB[h.best.relation]} it ${ago(h.best.at)}${h.best.sessionTitle ? ` in “${h.best.sessionTitle.slice(0, 60)}”` : ""}`);
  }
  const others = h.authors.filter((a) => !h.best || a.name !== authorName(h.best.by)).slice(0, 3);
  if (others.length) meta.push(`also ${others.map((a) => `${a.name}${a.count > 1 ? ` ×${a.count}` : ""}`).join(", ")}`);
  if (l.sessions > 1) meta.push(`${l.sessions} sessions`);
  if (l.archived) meta.push("archived");
  lines.push(`   ${meta.join(" · ")}`);
  const note = h.best?.note;
  if (note) lines.push(`   note: ${note}`);
  const text = snippet(h.best?.context, words, 120);
  if (text && text !== note) lines.push(`   “${text}”`);
  return lines.join("\n");
}

function hitJson(h: Hit, words: string[]) {
  const l = h.link;
  return {
    title: h.title, url: l.url, kind: l.kind, own: !!l.own, site: l.host, firstSeen: l.first_at, lastSeen: l.last_at,
    sessions: l.sessions, authors: h.authors, archived: !!l.archived, hiddenBecause: l.noise,
    best: h.best && { ...h.best, context: snippet(h.best.context, words, 200) },
  };
}

async function openStore(): Promise<LinksStore> {
  const config = loadConfig();
  return new LinksStore(DB_PATH, config.owner, { retention: config.retention });
}

async function freshen(store: LinksStore, budgetMs: number, quiet: boolean): Promise<void> {
  const config = loadConfig();
  const first = store.stats().files === 0;
  const r = await indexTranscripts(store, { sinceMs: Date.now() - config.backfillDays * 864e5, budgetMs });
  if (!quiet && (r.remaining > 0 || first))
    console.error(`(${r.remaining} transcripts not read yet${first ? "; this is the first run" : ""}. Run \`oh-links index\` once to read them all.)`);
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      by: { type: "string" }, view: { type: "string" }, kind: { type: "string" }, site: { type: "string" }, since: { type: "string" },
      limit: { type: "string" }, json: { type: "boolean" }, "no-index": { type: "boolean" }, note: { type: "string" }, title: { type: "string" },
      port: { type: "string" }, all: { type: "boolean" }, "rebuild-derived": { type: "boolean" }, "dry-run": { type: "boolean" }, help: { type: "boolean", short: "h" }, quiet: { type: "boolean", short: "q" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help || command === "help") {
    console.log(HELP);
    return 0;
  }
  const store = await openStore();
  try {
    const q: Query = {
      by: values.by === "human" || values.by === "agent" || values.by === "automation" ? values.by : undefined,
      view: values.view && (VIEWS as readonly string[]).includes(values.view) ? (values.view as View) : undefined,
      kinds: values.kind?.split(",").map((s) => s.trim()).filter(Boolean),
      host: values.site,
      since: since(values.since),
      limit: values.limit ? Number(values.limit) : command === "recent" ? 25 : 10,
    };
    if (values.view && !q.view) throw new Error(`--view takes ${VIEWS.join(", ")}`);
    if (values.by && !q.by) throw new Error("--by takes human, agent or automation");
    switch (command) {
      case "search":
      case "recent": {
        if (!values["no-index"]) await freshen(store, 2000, !!values.quiet || !!values.json);
        const text = command === "search" ? rest.join(" ") : "";
        if (command === "search" && !text.trim()) throw new Error("search needs words: oh-links search bun sqlite fts");
        const hits = command === "search" ? search(store, { ...q, text }) : list(store, { ...q, view: q.view ?? "reading" });
        const words = terms(text);
        if (values.json) console.log(JSON.stringify(hits.map((h) => hitJson(h, words)), null, 2));
        else if (!hits.length) console.log(command === "search" ? `No links match “${text}”. Try fewer or different words, or --view all.` : "Nothing here yet.");
        else {
          console.log(hits.map((h, i) => formatHit(h, i + 1, words)).join("\n\n"));
          if (command === "recent") console.log(`\n${count(store, { ...q, view: q.view ?? "reading" })} in this view.`);
        }
        return 0;
      }
      case "show": {
        const link = rest[0] ? store.resolve(rest[0]) : null;
        if (!link) throw new Error("No such link. Give its address as search shows it.");
        const sightings = store.sightingsOf(link.key);
        const keptUntil = store.keptUntil(link.key);
        if (values.json) {
          console.log(JSON.stringify({ link: { ...link, authors: JSON.parse(link.authors) }, keptUntil, sightings }, null, 2));
          return 0;
        }
        console.log(`${link.custom_title || link.title}\n${link.url}\n${link.kind}${link.own ? " (yours)" : ""} · ${link.host} · first ${ago(link.first_at)} · last ${ago(link.last_at)} · ${link.sessions} sessions${link.noise ? ` · hidden from the reading list: ${link.noise}` : ""}`);
        console.log(keptUntil ? `Kept until ${keptUntil.slice(0, 10)} unless it is seen again or saved.` : "Kept for good.");
        const first = sightings.at(-1);
        if (first) console.log(`First: ${authorName(first.by)} ${VERB[first.relation]} it ${when(first.at)}${first.sessionTitle ? ` in “${first.sessionTitle.slice(0, 70)}”` : ""}.`);
        if (sightings.length > Number(values.limit ?? 20)) console.log(`The newest ${Number(values.limit ?? 20)} of ${sightings.length} times it came up:`);
        for (const s of sightings.slice(0, Number(values.limit ?? 20))) {
          console.log(`\n- ${authorName(s.by)} ${VERB[s.relation]} it ${when(s.at)}${s.sessionTitle ? ` in “${s.sessionTitle.slice(0, 70)}”` : ""}${s.project ? ` (${s.project.replace(homedir(), "~")})` : ""}`);
          if (s.note) console.log(`  note: ${s.note}`);
          if (s.context) console.log(`  “${s.context.slice(0, 400)}”`);
        }
        return 0;
      }
      case "add": {
        const url = rest[0];
        if (!url) throw new Error("add needs an address: oh-links add https://… --note 'why it matters'");
        const who = caller();
        const by: Principal = values.by === "human" && who.by.kind === "agent" ? { kind: "human", via: "relay", app: who.by.app } : who.by;
        const s = store.save({ url, note: values.note, title: values.title, by, session: who.session, project: process.cwd(), source: "cli" });
        if (!s) throw new Error(`Not a web address: ${url}`);
        if (canonicalize(url)?.secret) console.error("A credential in the address was replaced before saving.");
        const link = store.link(s.key)!;
        if (values.json) console.log(JSON.stringify({ saved: s.url, title: link.title, by: authorName(by) }));
        else console.log(`Saved ${s.url}${link.sightings > 1 ? ` (seen ${link.sightings - 1} times before)` : ""}`);
        return 0;
      }
      case "archive":
      case "unarchive":
      case "rename": {
        const link = rest[0] ? store.resolve(rest[0]) : null;
        if (!link) throw new Error("No such link.");
        if (command === "rename") {
          const title = rest.slice(1).join(" ").trim();
          if (!title) throw new Error("rename needs a title");
          store.mark(link.key, "title", title);
        } else store.mark(link.key, "archived", command === "archive");
        console.log(`${command === "rename" ? "Renamed" : command === "archive" ? "Archived" : "Back on the list"}: ${link.url}`);
        return 0;
      }
      case "index": {
        const config = loadConfig();
        if (values["rebuild-derived"]) store.rebuildDerived();
        let n = 0;
        const r = await indexTranscripts(store, {
          sinceMs: values.all ? 0 : Date.now() - config.backfillDays * 864e5,
          onFile: () => {
            if (!values.quiet && ++n % 250 === 0) console.error(`… ${n} files`);
          },
        });
        const s = store.stats();
        console.log(`Read ${(r.bytes / 1e6).toFixed(1)} MB from ${r.files} transcripts in ${r.seconds.toFixed(1)} s: ${r.added} new sightings. ${s.links} links, ${s.readingList} on the reading list.`);
        return 0;
      }
      case "stats": {
        console.log(JSON.stringify({ ...store.stats(), retention: store.retention, device: store.device, db: DB_PATH }, null, 2));
        return 0;
      }
      case "prune": {
        const r = store.prune({ dryRun: !!values["dry-run"] });
        if (values.json) console.log(JSON.stringify(r));
        else console.log(`${values["dry-run"] ? "Would drop" : "Dropped"} ${r.sightings} sightings; ${r.links} links ${values["dry-run"] ? "would leave" : "left"} the store.`);
        return 0;
      }
      case "export": {
        const out = rest[0] ? Bun.file(rest[0]).writer() : null;
        for (const line of store.exportLines()) out ? out.write(line + "\n") : process.stdout.write(line + "\n");
        await out?.end();
        return 0;
      }
      case "import": {
        if (!rest[0] || !existsSync(rest[0])) throw new Error("import needs a file made by export");
        const lines: string[] = [];
        for await (const line of createInterface({ input: createReadStream(rest[0]) })) lines.push(line);
        const r = store.importLines(lines);
        console.log(`Added ${r.sightings} sightings and ${r.marks} marks.`);
        return 0;
      }
      case "serve": {
        const { serveLinks } = await import("./server.ts");
        const config = loadConfig();
        const served = await serveLinks(store, { port: values.port ? Number(values.port) : undefined, index: { sinceMs: Date.now() - config.backfillDays * 864e5 } });
        if (values.json) console.log(JSON.stringify({ url: served.url, port: served.port }));
        else console.log(`Links is at ${served.url}\nStop with Control-C.`);
        await new Promise<void>((resolve) => {
          const stop = () => {
            served.stop();
            resolve();
          };
          process.once("SIGINT", stop);
          process.once("SIGTERM", stop);
          process.stdin.on("end", () => values.json && stop()); // a parent that started us with --json stops us by closing stdin
          if (values.json) process.stdin.resume();
        });
        return 0;
      }
      default:
        console.error(`Unknown command: ${command}\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    store.close();
  }
}

if (import.meta.main) process.exit(await main());
