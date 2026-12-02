/**
 * `oh-sponge app …`: making an app from each template, listing and checking apps, calling a server
 * as an agent or the person, the log, serving an app, and `coral.post` becoming a Sponge post
 * credited to whoever made the call. Every app, store and folder here is made up.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AppInfo, Posted } from "@hraness/coral/app";
import { appCommand, callerOf, postedBy, poster, type AppCommandContext } from "../src/app-commands.ts";
import type { GatheredFile } from "../src/posts.ts";
import type { SpongeRecord } from "../src/records.ts";
import { OWNER, SECRETS, tempDir } from "./fixture.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

type Who = AppCommandContext["who"];
const PERSON: Who = { by: { kind: "human", app: "oh-sponge" } };
const CLAUDE: Who = { by: { kind: "agent", provider: "anthropic", app: "claude-code" }, session: "33333333-3333-4333-8333-333333333333" };

interface Ran {
  code: number;
  out: string;
  err: string;
}

/** A temp home with apps and apps-data folders of its own, and a Sponge that keeps what is committed. */
function world() {
  const dir = realpathSync(tempDir("sponge-apps-"));
  dirs.push(dir);
  const env = { HOME: join(dir, "home"), OH_APPS: join(dir, "apps"), OH_APPS_DATA: join(dir, "apps-data") };
  const committed: { record: SpongeRecord; files: GatheredFile[] }[] = [];
  const context = (who: Who = PERSON, stdin = "", out: string[] = [], err: string[] = []): AppCommandContext => ({
    env,
    cwd: dir,
    who,
    owner: () => OWNER,
    commit: async (record, files) => {
      committed.push({ record, files });
      return { kind: "post", created: true, thread: "thread-1" };
    },
    readStdin: async () => new TextEncoder().encode(stdin),
    print: (text) => out.push(text),
    warn: (text) => err.push(text),
  });
  const run = async (args: string[], options: { who?: Who; stdin?: string } = {}): Promise<Ran> => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await appCommand(args, context(options.who, options.stdin, out, err));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { dir, env, run, context, committed, folder: (id: string) => join(env.OH_APPS, id) };
}

/** An app server that posts to Sponge. */
const SHARER = `export default (coral) => ({
  async api(request, path) {
    if (path === "/api/share") return coral.json(await coral.post({ title: "Weekly numbers", why: "The numbers the person asked for each Monday.", markdown: "# Numbers\\n\\nAll steady.", name: "weekly" }));
    if (path === "/api/secret") return coral.json(await coral.post({ title: "Keys", markdown: "# Keys\\n\\n${SECRETS.github}" }));
  },
});
`;

describe("making an app", () => {
  test("new makes a working app, and check finds no problems without touching its data", async () => {
    const w = world();
    const made = await w.run(["new", "reading-queue", "--name", "Reading queue", "--icon", "books.vertical"]);
    expect(made.code).toBe(0);
    for (const f of ["coral.json", "server.ts", "ui/main.tsx", "ui/style.css"]) expect(existsSync(join(w.folder("reading-queue"), f))).toBe(true);
    expect(JSON.parse(readFileSync(join(w.folder("reading-queue"), "coral.json"), "utf8"))).toEqual({ name: "Reading queue", icon: "books.vertical", api: 1 });
    expect(made.out).toContain(
      "Next: edit it, then `oh-sponge app check reading-queue`. `oh-sponge app call reading-queue GET items` calls its server, and `oh-sponge app serve reading-queue` serves it to try.",
    );

    const checked = await w.run(["check", "reading-queue"]);
    expect(checked.code).toBe(0);
    expect(checked.out).toMatch(/^reading-queue: Reading queue\. page ui\/main\.tsx \(built in \d+ ms\), server server\.ts \(loaded in \d+ ms\)\.\nNo problems\.$/);
    // The check ran the server on an empty store of its own, not on the person's data.
    expect(existsSync(join(w.env.OH_APPS_DATA, "reading-queue"))).toBe(false);
  });

  test("the other templates: plain HTML, a page alone, and an app made elsewhere", async () => {
    const w = world();
    expect((await w.run(["new", "plain", "--html"])).code).toBe(0);
    expect(existsSync(join(w.folder("plain"), "index.html"))).toBe(true);
    expect(existsSync(join(w.folder("plain"), "ui"))).toBe(false);

    const alone = await w.run(["new", "counter", "--no-server"]);
    expect(existsSync(join(w.folder("counter"), "server.ts"))).toBe(false);
    expect(alone.out).not.toContain("app call");

    const away = await w.run(["new", "draft", "--in", "work", "--description", "Tried out before it is installed."]);
    const draft = join(w.dir, "work", "draft");
    expect(JSON.parse(readFileSync(join(draft, "coral.json"), "utf8")).description).toBe("Tried out before it is installed.");
    expect(away.out).toContain(`\`oh-sponge app check ${draft}\``);
    expect(away.out).toContain("outside the apps folder");

    for (const ref of ["plain", "counter", "work/draft"]) expect(await w.run(["check", ref])).toMatchObject({ code: 0, err: "" });
  });

  test("new refuses an id that doesn't fit or is taken, and writes nothing", async () => {
    const w = world();
    const bad = await w.run(["new", "Reading_Queue"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`"Reading_Queue" doesn't fit`);
    expect(existsSync(w.env.OH_APPS)).toBe(false);
    expect((await w.run(["new"])).err).toContain("new needs the app's id");

    expect((await w.run(["new", "tasks"])).code).toBe(0);
    const again = await w.run(["new", "tasks"]);
    expect(again.code).toBe(1);
    expect(again.err).toContain("already exists");
  });

  test("list shows each app, and says why one doesn't run", async () => {
    const w = world();
    expect((await w.run(["list"])).out).toContain("No apps yet");
    await w.run(["new", "tasks", "--description", "What to do this week."]);
    mkdirSync(w.folder("broken"), { recursive: true });
    writeFileSync(join(w.folder("broken"), "coral.json"), "{ not json");

    const listed = await w.run(["list"]);
    expect(listed.out).toContain("  tasks  Tasks: What to do this week.\n      page ui/main.tsx, server server.ts");
    expect(listed.out).toMatch(/ {2}broken {2}\(does not run: .+\)/);
    const json = JSON.parse((await w.run(["list", "--json"])).out) as { apps: { id: string }[] };
    expect(json.apps.map((a) => a.id)).toEqual(["broken", "tasks"]);
    expect(json.apps[1]).toMatchObject({ id: "tasks", name: "Tasks", page: "ui/main.tsx", server: "server.ts" });
  });

  test("check names a broken server and page, and exits 1", async () => {
    const w = world();
    await w.run(["new", "tasks"]);
    writeFileSync(join(w.folder("tasks"), "server.ts"), "export default () => { throw new Error('No store today'); };\n");
    writeFileSync(join(w.folder("tasks"), "ui", "main.tsx"), "export default () => <main>;\n");

    const checked = await w.run(["check", "tasks"]);
    expect(checked.code).toBe(1);
    expect(checked.out).toContain("The server: ");
    expect(checked.out).toContain("No store today");
    expect(checked.out).toContain("The page's build: ui/main.tsx:1:");
    const json = JSON.parse((await w.run(["check", "tasks", "--json"])).out) as { problems: { source: string }[] };
    expect(json.problems.map((p) => p.source).sort()).toEqual(["build", "server"]);
  });

  test("help, the guide, and an unknown command", async () => {
    const w = world();
    expect((await w.run([])).out).toContain("oh-sponge app new ID");
    expect((await w.run(["guide"])).out).toStartWith("# Coral apps");
    const unknown = await w.run(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err).toStartWith("Unknown app command: frobnicate");
  });
});

describe("calling an app", () => {
  test("call reads and writes the person's data as the page would", async () => {
    const w = world();
    await w.run(["new", "tasks"]);
    const added = await w.run(["call", "tasks", "POST", "items", '{"text":"Read the WAL paper"}'], { who: CLAUDE });
    expect(added).toMatchObject({ code: 0, out: '{"id":1}' });
    expect((await w.run(["call", "tasks", "POST", "items", "-"], { stdin: '{"text":"From standard input"}' })).code).toBe(0);

    const listed = JSON.parse((await w.run(["call", "tasks", "GET", "items", "--json"])).out);
    expect(listed).toMatchObject({ status: 200, type: "application/json; charset=utf-8", body: [{ id: 1, text: "Read the WAL paper", done: false }, { id: 2, text: "From standard input" }] });
    // The data lives apart from the code.
    expect(existsSync(join(w.env.OH_APPS_DATA, "tasks", "store.sqlite"))).toBe(true);

    const refused = await w.run(["call", "tasks", "POST", "items", '{"text":"  "}']);
    expect(refused.code).toBe(1);
    expect(refused.out).toBe('{"error":"An item needs text."}');
    expect(refused.err).toBe("HTTP 400");
  });

  test("call says what it needs", async () => {
    const w = world();
    await w.run(["new", "tasks"]);
    await w.run(["new", "counter", "--no-server"]);
    expect((await w.run(["call"])).err).toContain("Name the app");
    expect((await w.run(["call", "tasks"])).err).toContain("call needs a method and a path under api/");
    expect((await w.run(["call", "tasks", "GO!", "items"])).err).toContain("GO! is not a method");
    expect((await w.run(["call", "nothing", "GET", "items"])).err).toContain("There is no app called nothing");
    const pageOnly = await w.run(["call", "counter", "GET", "items"]);
    expect(pageOnly.code).toBe(1);
    expect(pageOnly.err).toContain("no server");
  });

  test("logs keep what the server printed and the errors it hit", async () => {
    const w = world();
    await w.run(["new", "tasks"]);
    writeFileSync(
      join(w.folder("tasks"), "server.ts"),
      `export default () => ({ api(request, path) { if (path === "/api/fail") throw new Error("It fell over"); console.log("asked for", path); return new Response("ok"); } });\n`,
    );
    expect((await w.run(["logs", "tasks"])).out).toContain("Tasks has logged nothing yet.");

    const said = await w.run(["call", "tasks", "GET", "hello"]);
    // A plain new Response("ok") names no type, and still reads as text.
    expect(said).toMatchObject({ code: 0, out: "ok", err: "[tasks] asked for /api/hello" });
    const failed = await w.run(["call", "tasks", "GET", "fail"]);
    expect(failed.code).toBe(1);
    expect(failed.out).toBe('{"error":"It fell over"}');
    // The stack comes with it, so an agent sees where without reading the log.
    expect(failed.err).toMatch(/^\[tasks error\] GET \/api\/fail failed: It fell over\n {4}Error: It fell over\n {8}at api \(.+\/tasks\/server\.ts:1:\d+\)\nHTTP 500$/);

    const logs = await w.run(["logs", "tasks"]);
    expect(logs.out).toMatch(/\(command\): asked for \/api\/hello/);
    expect(logs.out).toMatch(/\(command\) error: GET \/api\/fail failed: It fell over\n {4}Error: It fell over\n {8}at api /);
    const last = JSON.parse((await w.run(["logs", "tasks", "--json", "--limit", "1"])).out) as { text: string; via: string }[];
    expect(last).toHaveLength(1);
    expect(last[0]).toMatchObject({ level: "error", text: "GET /api/fail failed: It fell over", detail: expect.stringContaining("server.ts:1:"), via: "command" });
    expect((await w.run(["logs", "tasks", "--limit", "0"])).err).toContain("--limit takes a number");
  });

  test("serve --json gives OH a first line, serves the page, and stops when told", async () => {
    const w = world();
    await w.run(["new", "tasks"]);
    let stop!: () => void;
    let first!: (line: string) => void;
    const firstLine = new Promise<string>((resolve) => (first = resolve));
    const ctx: AppCommandContext = { ...w.context(), until: new Promise<void>((resolve) => (stop = resolve)), print: (text) => first(text) };
    const running = appCommand(["serve", "tasks", "--json"], ctx);

    const head = JSON.parse(await firstLine) as { url: string; app: AppInfo; data: string; problems: unknown[] };
    expect(head.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
    expect(head).toMatchObject({ app: { id: "tasks", name: "Tasks" }, data: join(w.env.OH_APPS_DATA, "tasks"), problems: [] });
    const page = await fetch(head.url);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("/coral/live.js");
    stop();
    expect(await running).toBe(0);
    expect(await fetch(head.url).catch(() => "stopped")).toBe("stopped");
  });
});

describe("coral.post", () => {
  test("a post from an agent's call is credited to the agent, under the app's name", async () => {
    const w = world();
    await w.run(["new", "sharer", "--name", "Weekly sharer"]);
    writeFileSync(join(w.folder("sharer"), "server.ts"), SHARER);

    const posted = await w.run(["call", "sharer", "POST", "share"], { who: CLAUDE });
    expect(posted.code).toBe(0);
    expect(JSON.parse(posted.out)).toMatchObject({ handedIn: false });
    const { record, files } = w.committed[0]!;
    expect(record).toMatchObject({
      kind: "post",
      by: { kind: "agent", provider: "anthropic", app: "claude-code", via: "app" },
      session: CLAUDE.session,
      post: { kind: "file", title: "Weekly numbers", why: "The numbers the person asked for each Monday.", name: "weekly", place: "Weekly sharer", files: [{ path: "index.md" }] },
    });
    expect(files.map((f) => [f.path, new TextDecoder().decode(f.data)])).toEqual([["index.md", "# Numbers\n\nAll steady."]]);

    await w.run(["call", "sharer", "POST", "share"]);
    expect(w.committed[1]!.record.by).toEqual({ kind: "human", app: "oh-sponge", via: "app" });
  });

  test("refuses a post that holds a credential, and says on which line", async () => {
    const w = world();
    await w.run(["new", "sharer"]);
    writeFileSync(join(w.folder("sharer"), "server.ts"), SHARER);
    const refused = await w.run(["call", "sharer", "POST", "secret"], { who: CLAUDE });
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("coral.post: line 3 of the post holds what looks like");
    expect(refused.out).not.toContain(SECRETS.github);
    expect(w.committed).toHaveLength(0);
  });

  test("takes one of url, markdown or html, as text", async () => {
    const w = world();
    await w.run(["new", "sharer"]);
    const post = poster(w.context(), w.folder("sharer"));
    const as = { app: { id: "sharer", name: "Sharer", icon: "app", api: 1 }, caller: null };
    await expect(post({ title: "Both", url: "https://example.com/a", markdown: "x" }, as)).rejects.toThrow("exactly one of url, markdown or html");
    await expect(post({ title: 5, markdown: "x" }, as)).rejects.toThrow(`"title" must be text`);
    await expect(post({ title: "Where", url: "not an address" }, as)).rejects.toThrow("not a web address");
    await expect(post("Just text", as)).rejects.toThrow("coral.post takes");
    await expect(post({ title: "", markdown: "x" }, as)).rejects.toThrow("coral.post: ");

    const link = (await post({ title: "The WAL paper", url: "https://example.com/wal" }, as)) as Posted;
    expect(link).toMatchObject({ handedIn: false, thread: link.id, link: `oh-computer://sponge/post/${link.id}`, markdown: `[The WAL paper](oh-computer://sponge/post/${link.id})` });
    expect(w.committed.at(-1)!.record).toMatchObject({ post: { kind: "link", url: "https://example.com/wal" } });
  });

  test("an app may make 10 new posts an hour, and keep a named one current more often", async () => {
    const w = world();
    await w.run(["new", "sharer"]);
    const post = poster(w.context(), w.folder("sharer"));
    const as = { app: { id: "sharer", name: "Sharer", icon: "app", api: 1 }, caller: null };
    for (let i = 0; i < 10; i++) await post({ title: `Run ${i}`, markdown: "Done." }, as);
    await expect(post({ title: "One more", markdown: "Done." }, as)).rejects.toThrow("Sharer made 10 new posts in the last hour");
    // A named post replaces itself, so it has room of its own.
    for (let i = 0; i < 60; i++) await post({ title: "Status", markdown: `Step ${i}`, name: "status" }, as);
    await expect(post({ title: "Status", markdown: "Again", name: "status" }, as)).rejects.toThrow("Sharer posted 60 versions in the last hour");
    expect(w.committed).toHaveLength(70);
    // Made on a timer, with no call behind it: credited to the app, as automation.
    expect(w.committed[0]!.record.by).toEqual({ kind: "automation", app: "oh-sponge", via: "app" });
  });

  test("whoever runs the command is the caller, and the caller gets the credit", () => {
    expect(callerOf(CLAUDE, { OH_SESSION_ID: "oh-1" })).toEqual({ kind: "agent", via: "command", app: "claude-code", session: CLAUDE.session, ohSession: "oh-1" });
    expect(callerOf(PERSON, {})).toEqual({ kind: "human", via: "command", app: "oh-sponge" });
    expect(postedBy({ kind: "agent", via: "command", app: "codex" })).toEqual({ kind: "agent", provider: "openai", app: "codex", via: "app" });
    expect(postedBy({ kind: "agent", via: "command", app: "Not An App!" })).toEqual({ kind: "agent", via: "app" });
    expect(postedBy({ kind: "human", via: "page" })).toEqual({ kind: "human", app: "oh-sponge", via: "app" });
    expect(postedBy(null)).toEqual({ kind: "automation", app: "oh-sponge", via: "app" });
  });
});

describe("the command", () => {
  test("an agent's call puts the post in Sponge's store, where `show` finds it", () => {
    const dir = realpathSync(tempDir("sponge-apps-cli-"));
    dirs.push(dir);
    mkdirSync(join(dir, "home"), { recursive: true });
    mkdirSync(join(dir, "transcripts"), { recursive: true });
    writeFileSync(join(dir, "sponge.json"), JSON.stringify({ owner: OWNER }));
    const env = (agent: boolean): Record<string, string> => ({
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      TZ: "UTC",
      OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"),
      OH_SPONGE_CONFIG: join(dir, "sponge.json"),
      OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"),
      OH_SPONGE_DROP: join(dir, "drop"),
      OH_APPS: join(dir, "apps"),
      OH_APPS_DATA: join(dir, "apps-data"),
      ...(agent ? { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "44444444-4444-4444-8444-444444444444" } : {}),
    });
    const run = (agent: boolean, ...args: string[]) => {
      const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), ...args], { env: env(agent), cwd: dir, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };

    expect(run(false, "app", "new", "sharer", "--name", "Weekly sharer").code).toBe(0);
    writeFileSync(join(dir, "apps", "sharer", "server.ts"), SHARER);
    const posted = run(true, "app", "call", "sharer", "POST", "share");
    expect(posted.code).toBe(0);
    expect(JSON.parse(posted.out)).toMatchObject({ handedIn: false });

    const shown = run(false, "show", "weekly");
    expect(shown.code).toBe(0);
    expect(shown.out).toContain("Weekly numbers");
    expect(shown.out).toContain("Weekly sharer");
    expect(shown.out).toContain("index.md");
  }, 30_000);
});
