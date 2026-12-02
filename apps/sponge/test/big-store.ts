/**
 * A large made-up store for timing: 160,000 sightings over two months from 60 folders, 40,000
 * links, 1,760 notes, 3,150 posts and 6,600 feedback rows. The same on every run. To build quickly
 * it leaves out each sighting's tier and the search index, and says so, as a store does after a new
 * SQLite: a program that writes to it makes both first, in steps.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { LinksStore } from "../src/store.ts";
import { gitRepo, gitWorktree, OWNER } from "./fixture.ts";

const DAY = 864e5;
export const BIG_STORE_NOW = new Date(Date.UTC(2026, 10, 20, 12));
const NOW = BIG_STORE_NOW;

const WORDS = (
  "write ahead log checkpoint page cache index query plan vacuum schema table column row key value " +
  "release build sign notarize publish journal note site main branch merge commit review check test " +
  "panel window session agent person post link file folder chart report coverage pricing plan sandbox"
).split(" ");
let seed = 42;
/** A whole number below n, the same sequence every run (mulberry32). */
const rand = (n: number) => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
};
const words = (n: number) => Array.from({ length: n }, () => WORDS[rand(WORDS.length)]).join(" ");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

/**
 * Build the store at `path`, with the folders its sessions worked in under `dir`. Returns a folder
 * to brief from: a worktree of the repository with the most going on.
 */
export function buildBigStore(dir: string, path: string): string {
  seed = 42;
  // Where the sessions worked: the repository, a folder inside it, three worktrees and one that was
  // deleted, forty other repositories, and fifteen folders outside any repository.
  const main = gitRepo(join(dir, "src", "widgets"), { origin: "git@github.com:acme/widgets.git" });
  mkdirSync(join(main, "apps", "web"), { recursive: true });
  const projects = [main, join(main, "apps", "web"), join(dir, "wt", "deleted")];
  for (let i = 0; i < 3; i++) projects.push(gitWorktree(main, join(dir, "wt", `widgets-${i}`), `w${i}`));
  for (let i = 0; i < 40; i++) projects.push(gitRepo(join(dir, "src", `repo-${i}`), { origin: `https://github.com/acme/repo-${i}.git` }));
  for (let i = 0; i < 15; i++) {
    projects.push(join(dir, "loose", `folder-${i}`));
    mkdirSync(projects.at(-1)!, { recursive: true });
  }
  const scopes = ["github.com/acme/widgets", ...Array.from({ length: 40 }, (_, i) => `github.com/acme/repo-${i}`)];

  const store = new LinksStore(path, OWNER, { now: () => NOW });
  const { db } = store;
  const device = store.device.id;
  const human = JSON.stringify({ kind: "human", app: "claude-code" });
  const agent = JSON.stringify({ kind: "agent", provider: "anthropic", app: "claude-code" });
  db.transaction(() => {
    const sighting = db.query(
      "INSERT INTO sightings (id, key, url, at, relation, by_kind, by_json, source, session, project, device, label, context, secret, action) VALUES (?, ?, ?, ?, ?, ?, ?, 'transcript', ?, ?, ?, ?, ?, 0, 0)",
    );
    for (let i = 0; i < 160_000; i++) {
      const k = rand(40_000);
      const url = `https://site-${k % 400}.example.com/articles/${k}`;
      const r = rand(100);
      const [relation, kind, by] = r < 5 ? ["sent", "human", human] : r < 6 ? ["saved", "human", human] : r < 30 ? ["sent", "agent", agent] : r < 60 ? ["visited", "agent", agent] : ["mentioned", "agent", agent];
      sighting.run(`s${i}`, url, url, ago((i / 160_000) * 60 * DAY), relation, kind, by, `session-${rand(3000)}`, rand(5) ? projects[rand(projects.length)]! : null, device, words(6), words(30));
    }
    db.run(
      `INSERT INTO links (key, url, host, kind, own, repo, title, first_at, last_at, sightings, sessions, human, agent, automation, human_sent, agent_sent, visited, mentioned, saved, subagent_only, noise, secret, action, authors)
       SELECT key, min(url), 'example.com', 'post', 0, NULL, min(label), min(at), max(at), count(*), count(DISTINCT session), sum(by_kind = 'human'), sum(by_kind = 'agent'), 0,
              sum(by_kind = 'human' AND relation = 'sent'), sum(by_kind = 'agent' AND relation = 'sent'), sum(relation = 'visited'), sum(relation = 'mentioned'), sum(relation = 'saved'), 0, NULL, 0, 0, '[]'
       FROM sightings GROUP BY key`,
    );

    const post = db.query(
      `INSERT INTO posts (id, thread, kind, at, title, why, body, scope, place, files, entry, bytes, by_kind, by_json, session, device, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'agent', ?, ?, ?, 'cli')`,
    );
    let n = 0;
    const add = (kind: "note" | "file", scope: string | null, at: string) => {
      const id = (n++).toString(16).padStart(16, "0");
      const files = kind === "file" ? JSON.stringify([{ path: "index.html", bytes: 20_000, sha256: "0".repeat(64) }]) : null;
      const place = scope ? scope.split("/").slice(-2).join("/") : "this Mac";
      post.run(id, id, kind, at, words(7), kind === "file" ? words(20) : null, kind === "note" ? words(40) : null, scope, place, files, files && "index.html", files ? 20_000 : 0, agent, `session-${rand(3000)}`, device);
    };
    // Notes over 80 days: 60 for this repository, 1,500 for the others, 200 for the whole Mac.
    for (let i = 0; i < 60; i++) add("note", scopes[0]!, ago(rand(80 * 24) * 36e5));
    for (let i = 0; i < 1500; i++) add("note", scopes[1 + rand(40)]!, ago(rand(80 * 24) * 36e5));
    for (let i = 0; i < 200; i++) add("note", null, ago(rand(80 * 24) * 36e5));
    // Posts for the person over 30 days: 150 here and 3,000 elsewhere.
    for (let i = 0; i < 150; i++) add("file", scopes[0]!, ago(rand(30 * 24) * 36e5));
    for (let i = 0; i < 3000; i++) add("file", scopes[1 + rand(40)]!, ago(rand(30 * 24) * 36e5));

    // What agents said about 6,000 searches, and 600 links the person opened from the page.
    const feedback = db.query("INSERT INTO feedback (id, at, verdict, keys, noise, by_kind, app) VALUES (?, ?, ?, ?, '[]', ?, ?)");
    for (let i = 0; i < 6000; i++) feedback.run(`fa${i}`, ago(rand(60 * 24) * 36e5), rand(3) ? "helped" : "missed", JSON.stringify([`https://site-${rand(400)}.example.com/articles/${rand(40_000)}`]), "agent", "claude-code");
    for (let i = 0; i < 600; i++) feedback.run(`fh${i}`, ago(rand(60 * 24) * 36e5), "opened", JSON.stringify([`https://site-${rand(400)}.example.com/articles/${rand(40_000)}`]), "human", "panel");
  })();
  store.posts.rebuildThreads();
  // The index it opened with is empty, so it is not the one these sightings need.
  db.run("DELETE FROM meta WHERE name = 'search_index'");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  store.close();
  return join(dir, "wt", "widgets-1");
}

