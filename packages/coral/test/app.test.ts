import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppError, callApp, checkApp, dataFolder, readApp, readLog, serveApp, unknownFields, type Caller, type ServeAppOptions, type ServedApp } from "../src/app/index.ts";
import { AppLog } from "../src/app/log.ts";
import { IMPORTS, NEEDS, runtimeModules } from "../src/app/modules.ts";

const root = mkdtempSync(join(tmpdir(), "coral-app-test-"));
const appsRoot = join(root, "apps");
const dataRoot = join(root, "data");
mkdirSync(appsRoot);
// A package installed above the apps, as in a repository an app is worked on in. Neither pages
// nor servers may use it: an app copied into the apps folder would lose it.
mkdirSync(join(root, "node_modules", "left-pad"), { recursive: true });
writeFileSync(join(root, "node_modules", "left-pad", "package.json"), JSON.stringify({ name: "left-pad", version: "1.3.0", main: "index.js" }));
writeFileSync(join(root, "node_modules", "left-pad", "index.js"), "module.exports = (s, n) => String(s).padStart(n);\n");
const running: ServedApp[] = [];
afterAll(async () => {
  await Promise.all(running.map((s) => s.stop()));
  rmSync(root, { recursive: true, force: true });
});

function makeApp(id: string, files: Record<string, string>, parent = appsRoot): string {
  const folder = join(parent, id);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(folder, rel, ".."), { recursive: true });
    writeFileSync(join(folder, rel), text);
  }
  return folder;
}

const manifest = (name: string, extra: object = {}) => JSON.stringify({ name, icon: "checklist", api: 1, ...extra });

const SERVER = `
const migrations = [{ version: 1, up: (db) => db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)") }];
export default (coral) => {
  const db = coral.store(migrations);
  console.log("started", coral.app.id);
  return {
    async api(request, path, call) {
      if (path === "/api/items" && request.method === "GET") return coral.json(db.query("SELECT id, text FROM items ORDER BY id").all());
      if (path === "/api/items" && request.method === "POST") {
        const { text } = await request.json();
        return coral.json(db.query("INSERT INTO items (text) VALUES (?) RETURNING id").get(text), 201);
      }
      if (path === "/api/who") return coral.json({ caller: call.caller, cookie: request.headers.get("cookie"), search: call.url.search });
      if (path === "/api/cookie") return new Response("ok", { headers: { "set-cookie": "a=b" } });
      if (path === "/api/throw") throw new Error("It fell over");
      if (path === "/api/hang") for (;;) {}
      if (path === "/api/post") return coral.json(await coral.post({ title: "Hello", markdown: "# Hi" }));
      if (path === "/api/markdown") return new Response(coral.markdown("<script>x()</script>\\n\\n**bold**"));
    },
  };
};
`;

const HTML = `<!doctype html>
<html><head><title>Items</title></head>
<body><button onclick="go()">Go</button>
<script>function go() {}</script>
<script type="module">import { api } from "@hraness/coral/page";</script>
</body></html>`;

async function serve(folder: string, options: Partial<ServeAppOptions> = {}): Promise<ServedApp> {
  const served = await serveApp(folder, { dataRoot, appsRoot, watch: false, hangMs: 400, ...options });
  running.push(served);
  return served;
}

const origin = (s: ServedApp) => `http://127.0.0.1:${s.port}`;
const send = (s: ServedApp, path: string, method: string, body?: unknown, headers: Record<string, string> = {}) =>
  fetch(s.url + path, { method, headers: { origin: origin(s), "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

/** Reads the app's event stream as it comes. */
async function events(s: ServedApp) {
  const response = await fetch(`${s.url}coral/events`);
  const reader = response.body!.getReader();
  let text = "";
  return {
    /** Wait until an event of this name arrives, and return its data. */
    async next(name: string, ms = 3_000): Promise<unknown> {
      const deadline = Date.now() + ms;
      for (;;) {
        const at = text.indexOf(`event: ${name}\n`);
        if (at >= 0) {
          const end = text.indexOf("\n\n", at);
          if (end >= 0) {
            const block = text.slice(at, end);
            text = text.slice(end + 2);
            return JSON.parse(block.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
          }
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(`no ${name} event; got: ${text}`);
        const chunk = await Promise.race([reader.read(), Bun.sleep(left).then(() => null)]);
        if (chunk && !chunk.done) text += new TextDecoder().decode(chunk.value);
      }
    },
    close: () => reader.cancel(),
  };
}

describe("an app's folder", () => {
  test("is read from coral.json, and its id is the folder's name", () => {
    const folder = makeApp("reading", { "coral.json": manifest("Reading", { description: "What to read next." }), "index.html": HTML });
    expect(readApp(folder)).toEqual({ id: "reading", name: "Reading", icon: "checklist", api: 1, description: "What to read next." });
  });

  test("says what to fix when it can't run", () => {
    const refusals: [string, Record<string, string>, RegExp][] = [
      ["Bad_Name", { "coral.json": manifest("X"), "index.html": HTML }, /lowercase letters/],
      ["no-manifest", { "index.html": HTML }, /has no coral.json/],
      ["not-json", { "coral.json": "{", "index.html": HTML }, /is not JSON/],
      ["no-name", { "coral.json": JSON.stringify({ api: 1 }), "index.html": HTML }, /needs "name"/],
      ["newer", { "coral.json": manifest("X", { api: 2 }), "index.html": HTML }, /written for a newer OH/],
      ["bad-icon", { "coral.json": manifest("X", { icon: "Not An Icon" }), "index.html": HTML }, /SF Symbol/],
      ["empty", { "coral.json": manifest("X") }, /neither a page nor a server/],
    ];
    for (const [id, files, said] of refusals) {
      const folder = makeApp(id, files, join(root, "refused"));
      expect(() => readApp(folder)).toThrow(AppError);
      expect(() => readApp(folder)).toThrow(said);
    }
  });

  test("lists fields this runtime doesn't know", () => {
    const folder = makeApp("extra", { "coral.json": manifest("Extra", { color: "red", $schema: "x" }), "index.html": HTML }, join(root, "other"));
    expect(unknownFields(folder)).toEqual(["color"]);
  });

  test("keeps its data under its id in the apps folder, and apart anywhere else", () => {
    const installed = makeApp("kept", { "coral.json": manifest("Kept"), "index.html": HTML });
    const elsewhere = makeApp("kept", { "coral.json": manifest("Kept"), "index.html": HTML }, join(root, "work"));
    expect(dataFolder(installed, "kept", dataRoot, appsRoot)).toBe(join(dataRoot, "kept"));
    expect(dataFolder(elsewhere, "kept", dataRoot, appsRoot)).toMatch(new RegExp(`^${join(dataRoot, "kept-")}[0-9a-f]{8}$`));
  });
});

describe("serving an app", () => {
  const folder = makeApp("items", {
    "coral.json": manifest("Items"),
    "server.ts": SERVER,
    "index.html": HTML,
    "notes.txt": "plain text",
    ".hidden.txt": "hidden",
    "store.sqlite": "not served",
    "deep/page.html": "<p>deep</p>",
  });
  writeFileSync(join(root, "outside.txt"), "outside the app");
  symlinkSync(join(root, "outside.txt"), join(folder, "link.txt"));
  let s: ServedApp;

  test("serves its page under a secret path, with a policy that allows only its own scripts", async () => {
    s = await serve(folder);
    expect(s.url).toBe(`http://127.0.0.1:${s.port}/${s.secret}/`);
    expect(s.data).toBe(join(dataRoot, "items"));
    expect(statSync(s.data).mode & 0o777).toBe(0o700);
    const response = await fetch(s.url);
    expect(response.status).toBe(200);
    const policy = response.headers.get("content-security-policy")!;
    const nonce = /'nonce-([^']+)'/.exec(policy)![1]!;
    const html = await response.text();
    // Every script carries the nonce: the runtime's, and the page's own.
    expect(html.match(/<script\b/g)!.length).toBe(html.match(new RegExp(`<script[^>]*nonce="${nonce.replace(/[+/=]/g, (c) => `\\${c}`)}"`, "g"))!.length);
    expect(html).toContain(`<script type="importmap"`);
    expect(html).toContain("coral/live.js");
    // The inline handler is allowed by its hash, and nothing else is.
    const hash = createHash("sha256").update("go()").digest("base64");
    expect(policy).toContain(`'unsafe-hashes' 'sha256-${hash}'`);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'self'");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  test("refuses other secrets, hosts, origins and sites", async () => {
    expect((await fetch(`${origin(s)}/wrong/`)).status).toBe(404);
    expect((await fetch(s.url.slice(0, -1), { redirect: "manual" })).headers.get("location")).toBe(`/${s.secret}/`);
    expect((await fetch(s.url, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await fetch(s.url, { headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect((await fetch(s.url, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    // A call that changes something must come from the app's own page.
    expect((await fetch(`${s.url}api/items`, { method: "POST", body: "{}" })).status).toBe(403);
  });

  test("serves the files a page may load, and nothing else", async () => {
    const notes = await fetch(`${s.url}notes.txt`);
    expect(notes.status).toBe(200);
    expect(notes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(notes.headers.get("content-security-policy")).toContain("sandbox");
    expect((await fetch(`${s.url}deep/page.html`)).headers.get("content-security-policy")).toContain("'nonce-");
    for (const path of [".hidden.txt", "server.ts", "store.sqlite", "link.txt", "..%2Foutside.txt", "deep/../notes.txt%00", "missing.txt", "coral/nothing.js"])
      expect([path, (await fetch(s.url + path)).status]).toEqual([path, 404]);
  });

  test("opens its main page at any address a person opens, for pages that route", async () => {
    const opened = await fetch(`${s.url}some/route`, { headers: { "sec-fetch-dest": "document" } });
    expect(opened.status).toBe(200);
    expect(await opened.text()).toContain("<button");
    expect((await fetch(`${s.url}some/route`)).status).toBe(404);
  });

  test("passes api/ to the app's server, and keeps cookies out both ways", async () => {
    expect((await send(s, "api/items", "POST", { text: "Milk" })).status).toBe(201);
    expect(await (await fetch(`${s.url}api/items`)).json()).toEqual([{ id: 1, text: "Milk" }]);
    const who = (await (await fetch(`${s.url}api/who?x=1`, { headers: { cookie: "session=1" } })).json()) as { caller: Caller; cookie: string | null; search: string };
    expect(who).toEqual({ caller: { kind: "human", via: "page" }, cookie: null, search: "?x=1" });
    const cookie = await fetch(`${s.url}api/cookie`);
    expect(cookie.headers.get("set-cookie")).toBeNull();
    expect(cookie.headers.get("content-security-policy")).toContain("sandbox");
    expect((await fetch(`${s.url}api/nothing`)).status).toBe(404);
  });

  test("answers a thrown error with a 500 that says what happened", async () => {
    const response = await fetch(`${s.url}api/throw`);
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "It fell over" });
  });

  test("restarts a server that holds its thread too long", async () => {
    const stuck = await fetch(`${s.url}api/hang`);
    expect(stuck.status).toBe(503);
    expect(((await stuck.json()) as { error: string }).error).toContain("held its thread");
    // A fresh server answers next, with the same data.
    expect(await (await fetch(`${s.url}api/items`)).json()).toEqual([{ id: 1, text: "Milk" }]);
  });

  test("gives pages Markdown that is safe to show", async () => {
    const html = await (await fetch(`${s.url}coral/markdown`, { method: "POST", headers: { origin: origin(s) }, body: "<script>x()</script>\n\n**bold**" })).text();
    expect(html).not.toContain("<script>");
    expect(html).toContain("<strong>bold</strong>");
    expect(await (await fetch(`${s.url}api/markdown`)).text()).not.toContain("<script>");
  });

  test("tells open pages when the data changes, and reloads them after an edit", async () => {
    const stream = await events(s);
    await send(s, "api/items", "POST", { text: "Eggs" });
    await stream.next("changed");
    writeFileSync(join(folder, "notes.txt"), "edited");
    await s.refresh();
    await stream.next("reload");
    await stream.close();
  });

  test("tells open pages about a write another program made to the store", async () => {
    await send(s, "api/items", "POST", { text: "Opened" });
    const stream = await events(s);
    const other = new Database(join(s.data, "store.sqlite"));
    other.run("INSERT INTO items (text) VALUES ('Written elsewhere')");
    other.close();
    await stream.next("changed", 3_000);
    await stream.close();
  });

  test("keeps a page's errors, and stops taking them past 30 a minute", async () => {
    const report = (message: string) => send(s, "coral/problem", "POST", { message, stack: "Error: x\n    at y", page: "/" });
    expect((await report("The page broke")).status).toBe(204);
    expect(s.problems()).toContainEqual(expect.objectContaining({ source: "page", message: "The page broke", page: "/" }));
    const statuses = [];
    for (let i = 0; i < 30; i++) statuses.push((await report(`again ${i}`)).status);
    expect(statuses.at(-1)).toBe(429);
    const about = (await (await fetch(`${s.url}coral/app`)).json()) as { app: { id: string } };
    expect(about.app.id).toBe("items");
  });

  test("logs what the server printed and the errors, in its data folder", async () => {
    await s.stop();
    const log = readLog(s.data, 500);
    expect(log.some((e) => e.text === "started items")).toBe(true);
    expect(log.some((e) => e.problem === "page" && e.text === "The page broke")).toBe(true);
    expect(statSync(join(s.data, ".coral", "log.jsonl")).mode & 0o777).toBe(0o600);
  });
});

describe("a page in React", () => {
  const folder = makeApp("react-page", {
    "coral.json": manifest("React page"),
    "ui/main.tsx": `import { useState } from "react";\nimport { api } from "@hraness/coral/page";\nimport "./style.css";\nexport default function App() { const [n] = useState(1); return <p className="n">{n}</p>; }\n`,
    "ui/style.css": ".n { color: var(--accent); }\n",
  });

  test("is built and served with its styles, React from the runtime", async () => {
    const s = await serve(folder);
    const html = await (await fetch(s.url)).text();
    const main = /coral\/build\/([0-9a-f]+)\/main\.js/.exec(html);
    expect(main).not.toBeNull();
    const js = await fetch(`${s.url}coral/build/${main![1]}/main.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("cache-control")).toContain("immutable");
    const code = await js.text();
    expect(code).toContain(`from "react"`);
    expect(code).not.toContain("useState=function");
    expect(html).toMatch(/<link rel="stylesheet" href="[^"]+coral\/build\/[0-9a-f]+\/[^"]+\.css">/);
    for (const name of ["react.js", "react-dom-client.js", "jsx-runtime.js", "page.js", "ui.js", "live.js", "mount.js", "tokens.css"])
      expect([name, (await fetch(`${s.url}coral/${name}`)).status]).toEqual([name, 200]);
  });

  test("names every module it needs in its head, after the import map", async () => {
    const s = await serve(folder);
    const html = await (await fetch(s.url)).text();
    const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]!);
    const names = preloads.map((href) => href.split("/").pop());
    // The page uses React, JSX and React DOM through mount.js. It never imports the UI kit, and
    // live.js has its own script tag already.
    for (const name of ["main.js", "mount.js", "react.js", "jsx-runtime.js", "react-dom.js", "react-dom-client.js"]) expect(names).toContain(name);
    expect(names).not.toContain("ui.js");
    expect(names).not.toContain("live.js");
    expect(new Set(names).size).toBe(names.length);
    expect(html.indexOf("modulepreload")).toBeGreaterThan(html.indexOf("importmap"));
    for (const href of preloads) expect([href, (await fetch(new URL(href, s.url))).status]).toEqual([href, 200]);
  });

  test("the table of what each runtime module imports matches the modules", async () => {
    const modules = await runtimeModules();
    const scanner = new Bun.Transpiler({ loader: "js" });
    for (const [file, needs] of Object.entries(NEEDS)) {
      const named = scanner.scanImports(modules[file]!).map((i) => (i.path === "./live.js" ? "live.js" : (IMPORTS[i.path] ?? i.path)));
      expect([file, [...new Set(named)].sort()]).toEqual([file, [...needs].sort()]);
    }
    expect(Object.keys(NEEDS).sort()).toEqual(Object.keys(modules).filter((f) => f.endsWith(".js")).sort());
  });

  test("that doesn't build shows where, and comes back once fixed", async () => {
    const s = await serve(folder);
    const good = readFileSync(join(folder, "ui/main.tsx"), "utf8");
    writeFileSync(join(folder, "ui/main.tsx"), `${good}\nexport const broken = <div>;\n`);
    await s.refresh();
    const failed = await fetch(s.url);
    expect(failed.status).toBe(500);
    const text = await failed.text();
    expect(text).toContain("page did not build");
    expect(text).toContain("ui/main.tsx:6:");
    expect(s.problems().map((p) => p.source)).toContain("build");
    writeFileSync(join(folder, "ui/main.tsx"), good);
    await s.refresh();
    expect((await fetch(s.url)).status).toBe(200);
    expect(s.problems()).toEqual([]);
  });

  test("that imports a package says what a page can import", async () => {
    const other = makeApp("npm-page", { "coral.json": manifest("Npm"), "ui/main.tsx": `import pad from "left-pad";\nexport default () => pad("x", 3);\n` });
    const s = await serve(other);
    expect((await fetch(s.url)).status).toBe(500);
    // Even where the package is installed somewhere above the folder: a page carries what it uses.
    expect(s.problems().find((p) => p.source === "build")?.message).toStartWith(`ui/main.tsx:1:17: "left-pad" is not something a page can import`);
  });

  test("that imports a file outside its folder says so", async () => {
    writeFileSync(join(appsRoot, "shared.ts"), "export const shared = 1;\n");
    const other = makeApp("outside-import", { "coral.json": manifest("Outside"), "ui/main.tsx": `import { shared } from "../../shared.ts";\nexport default () => shared;\n` });
    const s = await serve(other);
    expect(s.problems().find((p) => p.source === "build")?.message).toStartWith(`ui/main.tsx:1:24: "../../shared.ts" is outside the app's folder`);
  });
});

describe("an app's server", () => {
  test("that fails to load answers 503 saying why, until it is fixed", async () => {
    const folder = makeApp("broken-server", { "coral.json": manifest("Broken"), "server.ts": `export default () => { throw new Error("No store for you"); };\n`, "index.html": HTML });
    const s = await serve(folder);
    expect(s.problems()).toContainEqual(expect.objectContaining({ source: "server" }));
    const call = await fetch(`${s.url}api/items`);
    expect(call.status).toBe(503);
    expect(((await call.json()) as { error: string }).error).toContain("No store for you");
    const stream = await events(s);
    // A page that opens now hears about the problem first.
    expect(await stream.next("problem")).toMatchObject({ source: "server" });
    writeFileSync(join(folder, "server.ts"), SERVER);
    await s.refresh();
    expect(await stream.next("fixed")).toEqual({ source: "server" });
    expect((await fetch(`${s.url}api/items`)).status).toBe(200);
    await stream.close();
  });

  test("posts through its host, credited to whoever made the call", async () => {
    const seen: unknown[] = [];
    const folder = makeApp("poster", { "coral.json": manifest("Poster"), "server.ts": SERVER });
    const s = await serve(folder, { host: { post: (input, context) => (seen.push({ input, caller: context.caller, app: context.app.id }), { id: "p1", handedIn: false }) } });
    expect(await (await fetch(`${s.url}api/post`)).json()).toEqual({ id: "p1", handedIn: false });
    expect(seen).toEqual([{ input: { title: "Hello", markdown: "# Hi" }, caller: { kind: "human", via: "page" }, app: "poster" }]);
    // With no page, its main page says so.
    expect(await (await fetch(s.url)).text()).toContain("This app has no page");
  });
});

describe("what a server may import", () => {
  const serverProblem = async (id: string, files: Record<string, string>) => {
    const report = await checkApp(makeApp(id, { "coral.json": manifest("Imports"), ...files }));
    return report.problems.find((p) => p.source === "server")?.message;
  };

  test("bun: and node: modules, builtins, and files in its folder", async () => {
    const problem = await serverProblem("imports-fine", {
      "server.ts": [
        `import type { Coral } from "@hraness/coral/app";`,
        `import { Database } from "bun:sqlite";`,
        `import { join } from "node:path";`,
        `import fs from "fs";`,
        `import { $ } from "bun";`,
        `import unused from "left-pad";`,
        `import { two } from "./lib/two";`,
        `export default (coral: Coral) => ({ api: () => coral.json({ two, join: join("a", "b"), fs: typeof fs, db: typeof Database, shell: typeof $ }) });`,
      ].join("\n"),
      "lib/two.ts": `import { three } from "../lib/three.ts";\nexport const two = three - 1;\n`,
      "lib/three.ts": `export const three = 3;\n`,
    });
    expect(problem).toBeUndefined();
  });

  test("not a package, even one installed above the folder", async () => {
    expect(await serverProblem("imports-package", { "server.ts": `import pad from "left-pad";\nexport default () => ({ api: () => new Response(pad("x", 3)) });\n` })).toBe(
      `server.ts:1:17: "left-pad" is not something a server can import. A server imports bun: and node: modules and files in its own folder; nothing is installed from npm.`,
    );
  });

  test("not a package through another of its files, and not coral's functions", async () => {
    expect(
      await serverProblem("imports-deep", {
        "server.ts": `import { helper } from "./lib/helper.ts";\nexport default () => ({ api: () => new Response(helper()) });\n`,
        "lib/helper.ts": `// Formats durations.\nimport ms from "ms";\nexport const helper = () => ms(1000);\n`,
      }),
    ).toStartWith(`lib/helper.ts:2:16: "ms" is not something a server can import.`);
    expect(await serverProblem("imports-coral", { "server.ts": `import { AppError } from "@hraness/coral/app";\nexport default () => ({ api() { throw new AppError("x"); } });\n` })).toBe(
      `server.ts:1:26: a server takes only types from "@hraness/coral/app": write \`import type\`. What it does comes as the \`coral\` its default function receives.`,
    );
  });

  test("not a file outside its folder", async () => {
    writeFileSync(join(appsRoot, "shared-server.ts"), "export const shared = 1;\n");
    expect(await serverProblem("imports-outside", { "server.ts": `import { shared } from "../shared-server.ts";\nexport default (coral) => ({ api: () => coral.json(shared) });\n` })).toStartWith(
      `server.ts:1:24: "../shared-server.ts" is outside the app's folder.`,
    );
  });
});

describe("calling an app from a command", () => {
  const folder = makeApp("called", { "coral.json": manifest("Called"), "server.ts": SERVER, "index.html": HTML });
  const agent: Caller = { kind: "agent", via: "command", app: "claude-code" };

  test("reaches the same data as its page, as the caller", async () => {
    const options = { dataRoot, appsRoot, hangMs: 400 };
    const made = await callApp(folder, { method: "POST", path: "items", body: JSON.stringify({ text: "From an agent" }), headers: { "content-type": "application/json" }, caller: agent }, options);
    expect(made.status).toBe(201);
    const list = await callApp(folder, { method: "GET", path: "/api/items", caller: agent }, options);
    expect(JSON.parse(new TextDecoder().decode(list.body))).toEqual([{ id: 1, text: "From an agent" }]);
    const who = await callApp(folder, { method: "GET", path: "who", caller: agent }, options);
    expect(JSON.parse(new TextDecoder().decode(who.body)).caller).toEqual(agent);
    // A page serving the same app sees it.
    const s = await serve(folder);
    expect(await (await fetch(`${s.url}api/items`)).json()).toEqual([{ id: 1, text: "From an agent" }]);
    expect(readLog(dataFolder(folder, "called", dataRoot, appsRoot)).some((e) => e.via === "command" && e.text === "started called")).toBe(true);
  });

  test("that has no server says so", async () => {
    const pageOnly = makeApp("page-only", { "coral.json": manifest("Page only"), "index.html": HTML });
    await expect(callApp(pageOnly, { method: "GET", path: "items", caller: agent }, { dataRoot, appsRoot })).rejects.toThrow(/no server/);
  });
});

describe("checking an app", () => {
  test("loads its server on an empty store and builds its page", async () => {
    const folder = makeApp("checked", { "coral.json": manifest("Checked", { colour: "red" }), "server.ts": SERVER, "ui/main.tsx": "export default () => <p>Hi</p>;\n" });
    const report = await checkApp(folder);
    expect(report.problems).toEqual([]);
    expect(report.page).toBe("ui/main.tsx");
    expect(report.server).toBe("server.ts");
    expect(report.unknown).toEqual(["colour"]);
    expect(report.output).toContain("started checked");
    // The check's store is thrown away; the app's data is untouched.
    expect(lstatSync(join(dataRoot, "checked"), { throwIfNoEntry: false })).toBeUndefined();
  });

  test("reports each problem with where it came from", async () => {
    const folder = makeApp("unchecked", { "coral.json": manifest("Unchecked"), "server.ts": "export default 42;\n", "ui/main.tsx": "export default () => <p>;\n" });
    const report = await checkApp(folder);
    expect(report.problems.map((p) => p.source).sort()).toEqual(["build", "server"]);
  });
});

describe("an app's log", () => {
  test("keeps the newest entries in two files of 256 KB", () => {
    const data = join(root, "log-data");
    mkdirSync(data);
    const log = new AppLog(data, "page");
    const line = "x".repeat(1_000);
    for (let i = 0; i < 600; i++) {
      log.add({ level: "info", text: `${i} ${line}` });
      if (i % 50 === 49) log.flush();
    }
    log.flush();
    const entries = readLog(data, 10_000);
    expect(entries.at(-1)!.text.startsWith("599 ")).toBe(true);
    expect(entries.length).toBeLessThan(600);
    expect(entries.length).toBeGreaterThan(250);
    expect(statSync(join(data, ".coral", "log.jsonl")).size).toBeLessThanOrEqual(256 * 1024);
  });

  test("is not written through a link", () => {
    const data = join(root, "log-link");
    mkdirSync(join(data, ".coral"), { recursive: true });
    writeFileSync(join(root, "elsewhere.jsonl"), "");
    symlinkSync(join(root, "elsewhere.jsonl"), join(data, ".coral", "log.jsonl"));
    const log = new AppLog(data, "command");
    log.add({ level: "info", text: "hello" });
    log.flush();
    expect(readFileSync(join(root, "elsewhere.jsonl"), "utf8")).toBe("");
  });
});
