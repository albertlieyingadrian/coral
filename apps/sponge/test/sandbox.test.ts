/**
 * The command, run as a separate program, by a session that may read Sponge's store and not write
 * it. Two ways to take the permission away: file modes, which work on any system, and a macOS
 * sandbox profile, where the files' own modes still say yes and only the sandbox says no.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stdinReader, withAccess, type Access } from "../src/cli.ts";
import { LinksStore } from "../src/store.ts";
import { OWNER, SECRETS, tempDir } from "./fixture.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");
const WAL = "https://www.sqlite.org/wal.html";
const BUN = "https://bun.sh/docs/api/sqlite";
const DUCKDB = "https://duckdb.org/docs/stable/sql/introduction";

interface World {
  dir: string;
  storeDir: string;
  db: string;
  drop: string;
  env: Record<string, string>;
}

const dirs: string[] = [];
function unlock(dir: string): void {
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) unlock(p);
    else if (st.isFile()) chmodSync(p, 0o600);
  }
}
afterAll(() => {
  for (const d of dirs) {
    unlock(d);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A made-up home, store, config and transcript folder. Nothing here is the person's. */
function world(): World {
  const dir = realpathSync(tempDir("sponge-sandbox-"));
  dirs.push(dir);
  for (const name of ["home", "transcripts", "work"]) mkdirSync(join(dir, name));
  const storeDir = join(dir, "store");
  const drop = join(dir, "drop");
  return {
    dir, storeDir, drop, db: join(storeDir, "sponge.sqlite"),
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      OH_SPONGE_DB: join(storeDir, "sponge.sqlite"),
      OH_SPONGE_CONFIG: join(dir, "config.json"),
      OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"),
      OH_SPONGE_DROP: drop,
    },
  };
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** Run the command as the person at a terminal, or as a Codex session, optionally inside a macOS sandbox that may not write `deny`. */
function run(w: World, args: string[], as: "person" | "agent" = "person", deny?: string[]): Ran {
  const env = as === "agent" ? { ...w.env, CODEX_THREAD_ID: "thread-in-sandbox", CODEX_SANDBOX: "seatbelt" } : w.env;
  const command = [process.execPath, CLI, ...args];
  const profile = deny && `(version 1)(allow default)${deny.map((d) => `(deny file-write* (subpath ${JSON.stringify(d)}))`).join("")}`;
  const r = Bun.spawnSync({ cmd: profile ? ["/usr/bin/sandbox-exec", "-p", profile, ...command] : command, env, cwd: join(w.dir, "work"), stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const ok = (r: Ran): Ran => {
  if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.err || r.out}`);
  return r;
};
const stats = (w: World, as: "person" | "agent" = "person", deny?: string[]) => JSON.parse(ok(run(w, ["stats"], as, deny)).out);

/** Take away this user's permission to write a folder and what is in it, as file modes can. */
function lock(dir: string): void {
  for (const name of readdirSync(dir)) chmodSync(join(dir, name), 0o400);
  chmodSync(dir, 0o500);
}
/** Size and change time of everything in the store's folder: equal before and after means nothing was written. */
const footprint = (dir: string) => readdirSync(dir).sort().map((name) => { const st = statSync(join(dir, name)); return `${name} ${st.size} ${st.mtimeMs} ${st.ctimeMs}`; });

/** A store the person made, with two saved links. */
function seeded(): World {
  const w = world();
  ok(run(w, ["add", WAL, "--note", "how checkpoints work"]));
  ok(run(w, ["add", BUN, "--title", "Bun and SQLite"]));
  return w;
}

const asUser = process.getuid?.() === 0 ? test.skip : test;
const onMac = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? test : test.skip;
const LONG = 60_000;

describe("a session that may read the store and not write it", () => {
  asUser("searches, reads and hands in its changes, and the store's folder is not touched", () => {
    const w = seeded();
    lock(w.storeDir);
    const before = footprint(w.storeDir);

    const searched = ok(run(w, ["search", "checkpoints"], "agent"));
    expect(searched.out).toContain(WAL);
    expect(searched.out).toContain("note: how checkpoints work");
    const id = /Search (s[2-9a-hjkmnp-z]{6})\./.exec(searched.out)?.[1];
    expect(id).toBeString();
    expect(searched.err).toContain("may only read Sponge's store");

    expect(ok(run(w, ["feedback", id!, "1", "--note", "exactly the page"], "agent")).out).toContain("Handed in: result 1 was what you needed.");
    const added = ok(run(w, ["add", DUCKDB, "--note", "columnar, for the eval"], "agent"));
    expect(added.out).toContain(`Handed in: ${DUCKDB}`);
    expect(added.out).toContain("the next time it runs outside this sandbox");
    expect(ok(run(w, ["archive", BUN], "agent")).out).toContain(`Handed in: archive ${BUN}`);
    expect(ok(run(w, ["rename", WAL, "WAL,", "explained"], "agent")).out).toContain(`Handed in: rename ${WAL}`);

    expect(ok(run(w, ["show", WAL], "agent")).out).toContain("how checkpoints work");
    const recent = JSON.parse(ok(run(w, ["recent", "--json"], "agent")).out);
    expect(recent.hits.map((h: { url: string }) => h.url).sort()).toEqual([BUN, WAL].sort());
    expect(recent.search).toMatch(/^s/);
    expect(ok(run(w, ["report"], "agent")).out.length).toBeGreaterThan(0);
    expect(ok(run(w, ["export"], "agent")).out.split("\n").filter(Boolean).length).toBeGreaterThan(1);
    const during = stats(w, "agent");
    expect(during.access).toBe("read only");
    expect(during.links).toBe(2);
    expect(during.handedIn).toEqual({ taken: 0, refused: 0, lastRefused: null, waiting: 6 });

    expect(footprint(w.storeDir)).toEqual(before);

    // Outside the sandbox, the next command of any kind takes everything in.
    unlock(w.storeDir);
    const after = stats(w);
    expect(after.access).toBe("read and write");
    expect(after.handedIn).toEqual({ taken: 6, refused: 0, lastRefused: null, waiting: 0 });
    expect(after).toMatchObject({ links: 3, searches: 2, feedback: 1, marks: 2 });
    expect(readdirSync(w.drop)).toEqual([]);

    const shown = JSON.parse(ok(run(w, ["show", DUCKDB, "--json"])).out);
    expect(shown.sightings).toHaveLength(1);
    expect(shown.sightings[0]).toMatchObject({ relation: "saved", note: "columnar, for the eval", source: "drop", session: "thread-in-sandbox", by: { kind: "agent", app: "codex" } });
    expect(JSON.parse(ok(run(w, ["show", WAL, "--json"])).out).link.custom_title).toBe("WAL, explained");
    expect(JSON.parse(ok(run(w, ["show", BUN, "--json"])).out).link.archived).toBe(1);
    const report = JSON.parse(ok(run(w, ["report", "--json"])).out);
    expect(report.agents).toMatchObject({ searches: 2, judged: 1, helped: 1, helpedFirst: 1 });
    expect(report.finds).toBe(1);
    // The search the agent ran is in the store under the id it was shown, so saying the same again adds nothing.
    expect(ok(run(w, ["feedback", id!, "1", "--note", "exactly the page"], "agent")).out).toContain("Already recorded");
    expect(stats(w).feedback).toBe(1);
  }, LONG);

  asUser("is told plainly what needs to run outside the sandbox, and nothing is handed in for it", () => {
    const w = seeded();
    lock(w.storeDir);
    for (const args of [["index"], ["prune"], ["prune", "--dry-run"], ["import", join(w.dir, "nothing.jsonl")], ["serve", "--json"]]) {
      const r = run(w, args, "agent");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`\`oh-sponge ${args[0]}\` changes Sponge's store, and this session may only read it`);
      expect(r.err).toContain("Run it outside the sandbox.");
    }
    expect(run(w, ["add", "not an address"], "agent")).toMatchObject({ code: 1, err: "Not a web address: not an address\n" });
    expect(run(w, ["archive", "https://example.com/never-seen"], "agent")).toMatchObject({ code: 1, err: "No such link or post.\n" });
    expect(run(w, ["feedback", "s234567", "1"], "agent").err).toContain("No search s234567");
    expect(run(w, ["search"], "agent").err).toContain("search needs words");
    expect(existsSync(w.drop) ? readdirSync(w.drop) : []).toEqual([]);
  }, LONG);

  asUser("never leaves a credential in the temporary folder", () => {
    const w = seeded();
    lock(w.storeDir);
    const typed = `https://example.com/report?token=${SECRETS.query}`;
    const added = ok(run(w, ["add", typed, "--note", `use ${SECRETS.anthropic}`, "--title", `key ${SECRETS.github}`], "agent"));
    expect(added.err).toContain("A credential in the address was replaced before saving.");
    ok(run(w, ["search", "checkpoints", SECRETS.anthropic], "agent"));
    ok(run(w, ["feedback", "--note", `it printed ${SECRETS.github}`], "agent"));
    ok(run(w, ["rename", WAL, `the ${SECRETS.anthropic} page`], "agent"));
    const records = readdirSync(w.drop).map((id) => readFileSync(join(w.drop, id, "record.json"), "utf8"));
    expect(records).toHaveLength(4);
    for (const text of records) for (const secret of [SECRETS.query, SECRETS.anthropic, SECRETS.github]) expect(text).not.toContain(secret);
    expect(added.out).not.toContain(SECRETS.query);

    unlock(w.storeDir);
    expect(stats(w).handedIn).toMatchObject({ taken: 4, refused: 0 });
    const everything = ok(run(w, ["export"])).out;
    for (const secret of [SECRETS.query, SECRETS.anthropic, SECRETS.github]) expect(everything).not.toContain(secret);
    const link = JSON.parse(ok(run(w, ["show", "https://example.com/report?token=REDACTED", "--json"])).out).link;
    expect(link.secret).toBe(1);
  }, LONG);

  asUser("saves a link before any store exists, and searching says why it cannot", () => {
    const w = world();
    mkdirSync(w.storeDir, { mode: 0o500 }); // a folder this session may not write, with no store in it
    const searched = run(w, ["search", "anything"], "agent");
    expect(searched.code).toBe(1);
    expect(searched.err).toContain("Sponge has no store on this Mac yet, and this session may not create it");
    expect(run(w, ["stats"], "agent").code).toBe(1);
    expect(ok(run(w, ["add", WAL], "agent")).out).toContain(`Handed in: ${WAL}`);
    expect(readdirSync(w.storeDir)).toEqual([]);

    unlock(w.storeDir);
    const after = stats(w); // the first run outside makes the store and takes the link in
    expect(after.links).toBe(1);
    expect(after.handedIn).toMatchObject({ taken: 1, waiting: 0 });
  }, LONG);

  asUser("says so when it has nowhere to hand anything in, and still answers a search", () => {
    const w = seeded();
    lock(w.storeDir);
    const nowhere = join(w.dir, "locked");
    mkdirSync(nowhere, { mode: 0o500 });
    w.env.OH_SPONGE_DROP = join(nowhere, "drop");
    const added = run(w, ["add", DUCKDB], "agent");
    expect(added.code).toBe(1);
    expect(added.err).toContain("so nothing was recorded. Ask to run this command outside the sandbox.");
    const searched = ok(run(w, ["search", "checkpoints"], "agent"));
    expect(searched.out).toContain(WAL);
    expect(searched.out).not.toContain("oh-sponge feedback"); // no id to give feedback on
    expect(searched.err).toContain("This search was not recorded");
    expect(JSON.parse(ok(run(w, ["search", "checkpoints", "--json"], "agent")).out).search).toBeNull();
  }, LONG);

  asUser("reads a store whose log files are gone, as the last writer left it", () => {
    const w = seeded();
    rmSync(`${w.db}-wal`);
    rmSync(`${w.db}-shm`);
    lock(w.storeDir);
    expect(ok(run(w, ["search", "checkpoints"], "agent")).out).toContain(WAL);
    expect(readdirSync(w.storeDir)).toEqual(["sponge.sqlite"]);
  }, LONG);

  asUser("is refused politely by a store from before the schema it can read", () => {
    const w = world();
    mkdirSync(w.storeDir, { mode: 0o700 });
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const old = new Database(w.db, { create: true });
    old.exec("PRAGMA journal_mode = WAL; CREATE TABLE device (id TEXT, name TEXT, created_at TEXT); PRAGMA user_version = 2;");
    old.close();
    lock(w.storeDir);
    const r = run(w, ["search", "anything"], "agent");
    expect(r.code).toBe(1);
    expect(r.err).toContain("from an older version (schema 2)");
    expect(ok(run(w, ["add", WAL], "agent")).out).toContain("Handed in");
  }, LONG);
});

describe("posts and notes from a session that may only read the store", () => {
  /** Results in the session's work folder, beside a dotfile with a credential that is never posted. */
  function results(w: World): string {
    const out = join(w.dir, "work", "out");
    mkdirSync(join(out, "img"), { recursive: true });
    writeFileSync(join(out, "index.html"), "<h1>Coverage</h1><img src=img/chart.png>");
    writeFileSync(join(out, "img", "chart.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    writeFileSync(join(out, ".env"), `GITHUB_TOKEN=${SECRETS.github}\n`);
    return out;
  }
  const records = (w: World) => (existsSync(w.drop) ? readdirSync(w.drop) : []).map((id) => readFileSync(join(w.drop, id, "record.json"), "utf8"));

  asUser("hands in a post and a note, which are taken in byte for byte outside the sandbox", () => {
    const w = seeded();
    const out = results(w);
    lock(w.storeDir);
    const before = footprint(w.storeDir);

    const posted = JSON.parse(ok(run(w, ["post", "out", "--title", "Coverage by package", "--why", `auth fell to 61%, key ${SECRETS.anthropic}`, "--as", "coverage", "--json"], "agent")).out);
    expect(posted).toMatchObject({ posted: "Coverage by package", handedIn: true, ref: "coverage", link: `oh-computer://sponge/post/${posted.thread}`, markdown: `[Coverage by package](oh-computer://sponge/post/${posted.thread})` });
    expect(posted.thread).toMatch(/^n[0-9a-f]{15}$/);
    w.env.OH_SESSION_ID = "oh-1";
    expect(JSON.parse(ok(run(w, ["panel", "open", posted.link, "--json"], "agent")).out)).toEqual({ action: "open", ohSession: "oh-1", thread: posted.thread, handedIn: true });
    const noted = ok(run(w, ["note", "The release job reads the site from main when it publishes."], "agent"));
    expect(noted.out).toStartWith("Handed in: a note for work.");
    expect(noted.out).toContain("the next time it runs outside this sandbox");
    expect(footprint(w.storeDir)).toEqual(before);
    expect(existsSync(join(w.drop, posted.id, "files", ".env"))).toBe(false);
    for (const text of records(w)) for (const secret of [SECRETS.github, SECRETS.anthropic]) expect(text).not.toContain(secret);

    unlock(w.storeDir);
    expect(stats(w).handedIn).toMatchObject({ taken: 3, refused: 0, waiting: 0 });
    const kept = join(w.storeDir, "sponge-posts", posted.id);
    expect(readdirSync(kept).sort()).toEqual(["img", "index.html"]);
    for (const f of ["index.html", "img/chart.png"]) expect(readFileSync(join(kept, f))).toEqual(readFileSync(join(out, f)));
    const shown = JSON.parse(ok(run(w, ["show", "coverage", "--json"])).out);
    expect(shown).toMatchObject({ thread: posted.thread, link: posted.link, markdown: posted.markdown });
    expect(shown).toMatchObject({ title: "Coverage by package", name: "coverage", filesHere: true, folder: kept, shown: { source: "drop", session: "thread-in-sandbox", by: { kind: "agent", app: "codex" } } });
    expect(shown.why).not.toContain(SECRETS.anthropic);

    // From the sandbox again: the brief reads both, and a pin is handed in.
    lock(w.storeDir);
    const brief = ok(run(w, ["brief"], "agent"));
    expect(brief.out).toStartWith("Sponge brief for work: 1 note,");
    expect(brief.out).toContain("“The release job reads the site from main when it publishes.”");
    expect(brief.out).toContain("Coverage by package");
    expect(brief.out.trimEnd().split("\n").length).toBeLessThanOrEqual(40);
    expect(ok(run(w, ["pin", "coverage"], "agent")).out).toStartWith("Handed in: pin “Coverage by package”.");
    expect(ok(run(w, ["open", "coverage"], "agent")).out).toStartWith("Handed in: open “Coverage by package”.");
    unlock(w.storeDir);
    expect(JSON.parse(ok(run(w, ["show", "coverage", "--json"])).out).pinned).toBe(true);
    // The brief and the show from the sandbox count as reads of another session's post.
    expect(JSON.parse(ok(run(w, ["report", "--json"])).out).posts).toMatchObject({ made: 1, notes: 1, briefs: 1, asked: 2 });
  }, LONG);

  asUser("refuses a file that holds a credential before anything is handed in", () => {
    const w = seeded();
    mkdirSync(join(w.dir, "work", "notes"));
    writeFileSync(join(w.dir, "work", "notes", "deploy.md"), `# Deploy\n\nexport TOKEN=${SECRETS.github}\n`);
    lock(w.storeDir);
    const r = run(w, ["post", "notes", "--title", "Deploy notes"], "agent");
    expect(r.code).toBe(1);
    expect(r.err).toBe("deploy.md:3 holds what looks like a GitHub token. Take it out and post again.\n");
    expect(r.err + r.out).not.toContain(SECRETS.github);
    expect(records(w)).toEqual([]);
  }, LONG);

  asUser("copies a post's files into an empty folder, and never over what is there", () => {
    const w = seeded();
    results(w);
    ok(run(w, ["post", "out", "--title", "Coverage by package", "--as", "coverage"], "agent"));
    expect(ok(run(w, ["copy", "coverage", "start"], "agent")).out).toBe(`Copied 2 files of “Coverage by package” to ${join(w.dir, "work", "start")}.\n`);
    expect(readFileSync(join(w.dir, "work", "start", "index.html"), "utf8")).toBe("<h1>Coverage</h1><img src=img/chart.png>");
    writeFileSync(join(w.dir, "work", "start", "index.html"), "my own edit");
    const again = run(w, ["copy", "coverage", "start"], "agent");
    expect(again.code).toBe(1);
    expect(again.err).toContain("Sponge never overwrites.");
    expect(readFileSync(join(w.dir, "work", "start", "index.html"), "utf8")).toBe("my own edit");

    // A folder with anything else in it is refused too; one with only dot files is not.
    mkdirSync(join(w.dir, "work", "mine"));
    writeFileSync(join(w.dir, "work", "mine", "notes.txt"), "mine");
    expect(run(w, ["copy", "coverage", "mine"], "agent").err).toContain("already has notes.txt.");
    expect(readdirSync(join(w.dir, "work", "mine"))).toEqual(["notes.txt"]);
    mkdirSync(join(w.dir, "work", "dotted"));
    writeFileSync(join(w.dir, "work", "dotted", ".DS_Store"), "");
    ok(run(w, ["copy", "coverage", "dotted"], "agent"));
    expect(readdirSync(join(w.dir, "work", "dotted")).sort()).toEqual([".DS_Store", "img", "index.html"]);
  }, LONG);

  asUser("with no store at all, the brief is the one an empty store gives, and does not fail", () => {
    const w = world();
    mkdirSync(w.storeDir, { mode: 0o500 });
    const r = ok(run(w, ["brief"], "agent"));
    expect(r.out.trimEnd().split("\n")).toHaveLength(2);
    expect(r.out).toStartWith("Sponge has nothing for work yet:");
    expect(readdirSync(w.storeDir)).toEqual([]);
  }, LONG);

  test("a session that only looks makes no store, so it never starts Sponge on a Mac", () => {
    const w = world();
    mkdirSync(w.storeDir); // this session may write here, and nothing was ever left
    const brief = ok(run(w, ["brief"], "agent")).out;
    expect(brief.trimEnd().split("\n")).toHaveLength(2);
    expect(brief).toStartWith("Sponge has nothing for work yet:");
    expect(JSON.parse(ok(run(w, ["brief", "--json"], "agent")).out)).toMatchObject({ notes: [], globalNotes: [], links: [], posts: [] });
    expect(ok(run(w, ["guide"], "agent")).out).toContain("oh-sponge brief");
    expect(ok(run(w, ["posts"], "agent")).out).toBe("No posts yet.\n");
    expect(JSON.parse(ok(run(w, ["posts", "--notes", "--json"])).out)).toEqual([]);
    for (const args of [["show", "coverage"], ["copy", "coverage", "from-coverage"], ["report"], ["stats"], ["export"]]) {
      const r = run(w, args);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Sponge has nothing on this Mac yet.");
    }
    expect(readdirSync(w.storeDir)).toEqual([]);
    expect(readdirSync(join(w.dir, "work"))).toEqual([]);
    expect(existsSync(w.drop)).toBe(false);

    // Leaving something is Sponge's first use, and from then on a look reads the store.
    ok(run(w, ["note", "The release job reads the site from main when it publishes."], "agent"));
    expect(existsSync(w.db)).toBe(true);
    expect(ok(run(w, ["brief"], "agent")).out).toContain("The release job reads the site from main");
    expect(stats(w).posts.notes).toBe(1);
  }, LONG);

  test("the guide is the skill without its header", () => {
    const w = world();
    const r = ok(run(w, ["guide"]));
    expect(r.out).toStartWith("# oh-sponge\n");
    expect(r.out).not.toContain("description:");
    expect(r.out).toContain("oh-sponge brief");
  }, LONG);
});

describe("in a macOS sandbox, where the files' own modes still allow writing", () => {
  onMac("reads, hands in, and leaves the store's folder untouched", () => {
    const w = seeded();
    const before = footprint(w.storeDir);
    expect(statSync(w.storeDir).mode & 0o777).toBe(0o700);

    const searched = ok(run(w, ["search", "checkpoints"], "agent", [w.storeDir]));
    expect(searched.out).toContain(WAL);
    const id = /Search (s[2-9a-hjkmnp-z]{6})\./.exec(searched.out)?.[1];
    expect(ok(run(w, ["feedback", id!, "1"], "agent", [w.storeDir])).out).toContain("Handed in");
    expect(ok(run(w, ["add", DUCKDB], "agent", [w.storeDir])).out).toContain(`Handed in: ${DUCKDB}`);
    expect(stats(w, "agent", [w.storeDir])).toMatchObject({ access: "read only", handedIn: { waiting: 3 } });
    expect(run(w, ["index"], "agent", [w.storeDir]).err).toContain("Run it outside the sandbox.");
    expect(footprint(w.storeDir)).toEqual(before);

    expect(stats(w)).toMatchObject({ links: 3, searches: 1, feedback: 1, handedIn: { taken: 3, refused: 0, waiting: 0 } });
  }, LONG);

  onMac("hands in a post, whose files reach the store's own folder outside the sandbox", () => {
    const w = seeded();
    writeFileSync(join(w.dir, "work", "plan.md"), "# Plan\n\n1. Migrate.\n");
    const before = footprint(w.storeDir);
    const posted = JSON.parse(ok(run(w, ["post", "plan.md", "--title", "Migration plan", "--json"], "agent", [w.storeDir])).out);
    expect(posted.handedIn).toBe(true);
    expect(posted.link).toBe(`oh-computer://sponge/post/${posted.id}`);
    expect(footprint(w.storeDir)).toEqual(before);
    expect(stats(w)).toMatchObject({ handedIn: { taken: 1, refused: 0, waiting: 0 } });
    expect(readFileSync(join(w.storeDir, "sponge-posts", posted.id, "plan.md"), "utf8")).toBe("# Plan\n\n1. Migrate.\n");
  }, LONG);

  onMac("reads while another program is writing the store", async () => {
    const w = seeded();
    const store = new LinksStore(w.db, OWNER);
    try {
      for (let i = 0; i < 20; i++) store.save({ url: `https://example.com/written-meanwhile-${i}`, by: { kind: "human", app: "oh-sponge" }, source: "cli" });
      // The writer is still open, with these twenty links in its log and not yet in the main file.
      const during = stats(w, "agent", [w.storeDir]);
      expect(during.links).toBe(22);
      expect(during.access).toBe("read only");
      expect(ok(run(w, ["add", DUCKDB], "agent", [w.storeDir])).out).toContain("Handed in");
    } finally {
      store.close();
    }
    expect(stats(w).links).toBe(23);
  }, LONG);

  onMac("with nowhere at all to write, reads and says what was not recorded", () => {
    const w = seeded();
    const everything = [w.dir];
    const searched = ok(run(w, ["search", "checkpoints"], "agent", everything));
    expect(searched.out).toContain(WAL);
    expect(searched.err).toContain("This search was not recorded");
    expect(run(w, ["add", DUCKDB], "agent", everything)).toMatchObject({ code: 1 });
    expect(existsSync(w.drop)).toBe(false);
  }, LONG);
});

describe("when the store looked writable and the first write is refused", () => {
  const refusal = () => Object.assign(new Error("attempt to write a readonly database"), { code: "SQLITE_READONLY" });
  const fake = (writable: boolean, closed: string[]): Access => ({ store: { close: () => closed.push(writable ? "writer" : "reader") } as unknown as LinksStore, writable, folders: [] });

  test("the command runs once more as a reader, and both stores are closed", async () => {
    const closed: string[] = [];
    const opened: boolean[] = [];
    const ran: boolean[] = [];
    const result = await withAccess(
      (readOnly) => (opened.push(readOnly), fake(!readOnly, closed)),
      async (access) => {
        ran.push(access.writable);
        if (access.writable) throw refusal();
        return "handed in";
      },
    );
    expect(result).toBe("handed in");
    expect(opened).toEqual([false, true]);
    expect(ran).toEqual([true, false]);
    expect(closed).toEqual(["writer", "reader"]);
  });

  test("any other failure is reported as it is, without a second run", async () => {
    const closed: string[] = [];
    let runs = 0;
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    await expect(withAccess(() => fake(true, closed), async () => { runs++; throw busy; })).rejects.toBe(busy);
    expect(runs).toBe(1);
    expect(closed).toEqual(["writer"]);
  });

  test("a reader that is refused is not run again", async () => {
    const closed: string[] = [];
    let runs = 0;
    await expect(withAccess(() => fake(false, closed), async () => { runs++; throw refusal(); })).rejects.toThrow("readonly");
    expect(runs).toBe(1);
    expect(closed).toEqual(["reader"]);
  });
});

describe("standard input", () => {
  const chunks = (...parts: Uint8Array[]) => {
    const read = { count: 0 };
    return { read, source: async function* () { read.count++; yield* parts; } };
  };

  test("is read once, so a command run again as a reader gets the same bytes", async () => {
    const { read, source } = chunks(new TextEncoder().encode("# Plan\n"), new TextEncoder().encode("Step 3 needs your yes.\n"));
    const stdin = stdinReader(source);
    const first = await stdin(1000);
    expect(new TextDecoder().decode(first)).toBe("# Plan\nStep 3 needs your yes.\n");
    expect(await stdin(1000)).toBe(first);
    expect(read.count).toBe(1);
  });

  test("past the limit, every read gets the same refusal", async () => {
    const { read, source } = chunks(new Uint8Array(600), new Uint8Array(600));
    const stdin = stdinReader(source);
    await expect(stdin(1000)).rejects.toThrow("Standard input is over");
    await expect(stdin(1000)).rejects.toThrow("Standard input is over");
    expect(read.count).toBe(1);
  });
});
