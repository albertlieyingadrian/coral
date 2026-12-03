/**
 * `oh-board app …`: Coral apps, the small tools agents make for the person. Each is a folder in
 * ~/.local/share/oh/apps with a coral.json, a page and, if it needs one, a server, and OH shows it
 * as a tab. These commands start one from a template, check it, call its server the way its page
 * would, read its log and serve it to try it.
 *
 * An app's server may also put something in Board with `coral.post`; this file is where that
 * becomes a post, credited to whoever made the call.
 */
import { API_VERSION, AppError, ID_PATTERN, callApp, checkApp, dataFolder, pageEntry, readApp, readLog, serveApp, serverEntry } from "@hraness/coral/app";
import type { AppEvent, AppInfo, AppPost, Caller, HostFunctions, Posted, RuntimeModules } from "@hraness/coral/app";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ago } from "./format.ts";
import { LIMITS, PostError, addressKind, asFile, checkPost, credentialIn, placeOf, postLink, threadOf, type GatheredFile, type PostKind } from "./posts.ts";
import { newEnvelope, type Applied, type SpongeRecord } from "./records.ts";
import type { Principal } from "./types.ts";
import type { Owner } from "./url.ts";

import guide from "../APPS.md" with { type: "text" };

/** What a release build carries: the page runtime and the worker that runs app servers. Run from source, both are found on first use. */
export interface AppRuntime {
  modules?: RuntimeModules;
  worker?: string | URL;
}

export interface AppCommandContext {
  env: Record<string, string | undefined>;
  cwd: string;
  runtime?: AppRuntime;
  /** Who runs this command, as Board credits it. */
  who: { by: Principal; session?: string };
  owner(): Owner;
  /** Put a record in Board's store, or hand it in where this session may not write it; null means handed in. */
  commit(record: SpongeRecord, files: GatheredFile[]): Promise<Applied | null>;
  readStdin(maxBytes: number): Promise<Uint8Array>;
  print(text: string): void;
  warn(text: string): void;
  /** Resolves when `serve` should stop. By default: Control-C, or standard input closing under --json. */
  until?: Promise<void>;
}

const dataHome = (env: Record<string, string | undefined>) => env.XDG_DATA_HOME ?? join(env.HOME ?? homedir(), ".local", "share");
/** Where apps live: `OH_APPS`, or ~/.local/share/oh/apps. */
export const appsRoot = (env: Record<string, string | undefined>) => env.OH_APPS ?? join(dataHome(env), "oh", "apps");
/** Where apps keep their data, apart from their code: `OH_APPS_DATA`, or ~/.local/share/oh/apps-data. */
export const appsDataRoot = (env: Record<string, string | undefined>) => env.OH_APPS_DATA ?? join(dataHome(env), "oh", "apps-data");

export const APP_HELP = `Apps: small tools you make for the person, each a folder in ~/.local/share/oh/apps that OH
shows as a tab. Read \`oh-board app guide\` before writing one.

  oh-board app guide           How an app is made: its folder, its server, its page, its data
  oh-board app new ID          Start one from a template   [--name TEXT] [--icon SYMBOL]
      --html                    A page in plain HTML instead of React (ui/main.tsx)
      --no-server               No server: a page alone keeps nothing
      --in DIR                  Make it in DIR instead of the apps folder, to work on it there
  oh-board app list            The apps, and where each one's folder is   [--json]
  oh-board app check ID|DIR    Check coral.json, load the server on an empty store, build the page
  oh-board app call ID|DIR METHOD PATH [BODY|-]
                                Call the app's server as its page would, as you: GET items,
                                POST items '{"text":"…"}'   [--type MIME] [--out FILE] [--json]
  oh-board app logs ID|DIR     What its server printed, and the errors it and its pages hit
                                [--limit N] [--json]
  oh-board app serve ID|DIR    Serve it on 127.0.0.1 to try it   [--port N] [--json]
`;

/** `oh-board app …`. Returns the exit code. */
export async function appCommand(argv: string[], ctx: AppCommandContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      name: { type: "string" }, icon: { type: "string" }, description: { type: "string" }, html: { type: "boolean" }, server: { type: "boolean" },
      in: { type: "string" }, json: { type: "boolean" }, port: { type: "string" }, limit: { type: "string" }, type: { type: "string" },
      out: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (!command || values.help || command === "help") {
    ctx.print(APP_HELP);
    return 0;
  }
  const roots = { apps: appsRoot(ctx.env), data: appsDataRoot(ctx.env) };
  try {
    switch (command) {
      case "guide":
        ctx.print(guide);
        return 0;
      case "list":
        return list(ctx, roots.apps, values.json === true);
      case "new":
        return make(ctx, roots.apps, rest[0], values);
      case "check":
        return await check(ctx, find(ctx, roots.apps, rest[0]), values.json === true);
      case "logs":
        return logs(ctx, roots, find(ctx, roots.apps, rest[0]), values);
      case "call":
        return await call(ctx, roots, find(ctx, roots.apps, rest[0]), rest.slice(1), values);
      case "serve":
        return await serve(ctx, roots, find(ctx, roots.apps, rest[0]), values);
      default:
        ctx.warn(`Unknown app command: ${command}\n\n${APP_HELP}`);
        return 2;
    }
  } catch (error) {
    if (error instanceof AppError || error instanceof PostError) {
      ctx.warn(error.message);
      return 1;
    }
    throw error;
  }
}

/** An app by its id in the apps folder, or by its folder's path. */
function find(ctx: AppCommandContext, root: string, target: string | undefined): string {
  if (!target) throw new AppError("Name the app: its id, such as checklist, or its folder's path. `oh-board app list` shows the apps.");
  const byPath = target.includes("/") || target === "." || target === "..";
  if (!byPath && ID_PATTERN.test(target)) {
    const installed = join(root, target);
    if (existsSync(installed)) return installed;
    const here = resolve(ctx.cwd, target);
    if (existsSync(join(here, "coral.json"))) return here;
    throw new AppError(`There is no app called ${target} in ${root}. \`oh-board app list\` shows the apps, and \`oh-board app new ${target}\` makes one.`);
  }
  const path = resolve(ctx.cwd, target.startsWith("~/") ? join(ctx.env.HOME ?? homedir(), target.slice(2)) : target);
  if (!existsSync(path)) throw new AppError(`There is no folder at ${path}.`);
  return path;
}

// ---- list

function list(ctx: AppCommandContext, root: string, json: boolean): number {
  let names: string[] = [];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    // no apps folder yet
  }
  const apps = names.map((name) => {
    const folder = join(root, name);
    try {
      const app = readApp(folder);
      return { ...app, folder, page: pageEntry(folder), server: serverEntry(folder) };
    } catch (error) {
      return { id: name, folder, problem: (error as Error).message };
    }
  });
  if (json) {
    ctx.print(JSON.stringify({ folder: root, apps }));
    return 0;
  }
  if (!apps.length) {
    ctx.print(`No apps yet in ${root}. \`oh-board app new ID\` starts one; \`oh-board app guide\` says how they work.`);
    return 0;
  }
  ctx.print(`Apps in ${root}:\n`);
  for (const a of apps) {
    if ("problem" in a) {
      ctx.print(`  ${a.id}  (does not run: ${a.problem})`);
      continue;
    }
    const parts = [a.page ? `page ${a.page}` : "no page", a.server ? `server ${a.server}` : "no server"];
    ctx.print(`  ${a.id}  ${a.name}${a.description ? `: ${a.description}` : ""}\n      ${parts.join(", ")}`);
  }
  return 0;
}

// ---- new

type Values = Record<string, string | boolean | undefined>;

function make(ctx: AppCommandContext, root: string, id: string | undefined, values: Values): number {
  if (!id) throw new AppError("new needs the app's id, which is also its folder's name: oh-board app new checklist --name \"Checklist\"");
  if (!ID_PATTERN.test(id)) throw new AppError(`An app's id takes lowercase letters, digits and dashes, up to 40, such as "reading-queue". "${id}" doesn't fit.`);
  const parent = typeof values.in === "string" ? resolve(ctx.cwd, values.in) : root;
  const folder = join(parent, id);
  if (lstatSync(folder, { throwIfNoEntry: false })) throw new AppError(`${folder} already exists. Pick another id, or edit that app.`);
  const name = typeof values.name === "string" && values.name.trim() ? values.name.trim() : id.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
  const icon = typeof values.icon === "string" ? values.icon : "app";
  const description = typeof values.description === "string" ? values.description.trim() : "";
  const server = values.server !== false;
  const html = values.html === true;

  const files = new Map<string, string>();
  files.set("coral.json", `${JSON.stringify({ name, icon, api: API_VERSION, ...(description ? { description } : {}) }, null, 2)}\n`);
  if (server) files.set("server.ts", SERVER_TEMPLATE);
  if (html) files.set("index.html", htmlTemplate(name, server));
  else {
    files.set("ui/main.tsx", server ? tsxTemplate(name) : PAGE_ONLY_TEMPLATE.replaceAll("NAME", escapeJsx(name)));
    files.set("ui/style.css", STYLE_TEMPLATE);
  }
  // Check before writing anything, so a refused name leaves no half-made folder.
  try {
    mkdirSync(parent, { recursive: true });
  } catch (error) {
    throw new AppError(`Could not make ${parent}: ${(error as Error).message}. Make the app where this session may write, with --in DIR.`);
  }
  try {
    for (const [rel, text] of files) {
      mkdirSync(join(folder, rel, ".."), { recursive: true });
      writeFileSync(join(folder, rel), text, { flag: "wx" });
    }
  } catch (error) {
    throw new AppError(`Could not write ${folder}: ${(error as Error).message}. Make the app where this session may write, with --in DIR.`);
  }
  readApp(folder);
  const ref = parent === root ? id : folder;
  ctx.print(`Made ${name} in ${folder}:\n${[...files.keys()].map((f) => `  ${f}`).join("\n")}\n`);
  ctx.print(`Next: edit it, then \`oh-board app check ${ref}\`.${server ? ` \`oh-board app call ${ref} GET items\` calls its server, and` : ""} \`oh-board app serve ${ref}\` serves it to try.`);
  if (parent !== root) ctx.print(`It is outside the apps folder (${root}), so OH doesn't show it as a tab, and its data is kept apart from an installed copy's. Copy the folder there to install it.`);
  return 0;
}

const escapeJsx = (s: string) => s.replace(/[{}<>&]/g, (c) => `{"${c}"}`);
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SERVER_TEMPLATE = `import type { Coral, Migration } from "@hraness/coral/app";

// Each migration runs once, in order, the first time the store opens after it is added.
// Add new ones at the end, and never edit one that has run: the person's data depends on it.
const migrations: Migration[] = [
  {
    version: 1,
    up: (db) => db.exec(\`CREATE TABLE items (
      id INTEGER PRIMARY KEY,
      text TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL
    )\`),
  },
];

interface Item {
  id: number;
  text: string;
  done: boolean;
  at: string;
}

export default (coral: Coral) => {
  const db = coral.store(migrations);
  const items = () =>
    db
      .query<{ id: number; text: string; done: number; at: string }, []>("SELECT id, text, done, at FROM items ORDER BY id")
      .all()
      .map((r): Item => ({ ...r, done: r.done === 1 }));

  return {
    async api(request: Request, path: string) {
      if (path === "/api/items" && request.method === "GET") return coral.json(items());
      if (path === "/api/items" && request.method === "POST") {
        const { text } = (await request.json()) as { text?: unknown };
        if (typeof text !== "string" || !text.trim()) return coral.json({ error: "An item needs text." }, 400);
        const row = db.query("INSERT INTO items (text, at) VALUES (?, ?) RETURNING id").get(text.trim(), coral.now().toISOString()) as { id: number };
        return coral.json({ id: row.id }, 201);
      }
      const one = /^\\/api\\/items\\/(\\d+)$/.exec(path);
      if (one && request.method === "PATCH") {
        const { done } = (await request.json()) as { done?: unknown };
        db.query("UPDATE items SET done = ? WHERE id = ?").run(done ? 1 : 0, Number(one[1]));
        return coral.json({ ok: true });
      }
      if (one && request.method === "DELETE") {
        db.query("DELETE FROM items WHERE id = ?").run(Number(one[1]));
        return coral.json({ ok: true });
      }
      // Nothing here: the caller gets a 404.
    },
  };
};
`;

function tsxTemplate(name: string): string {
  return `import { api, useData } from "@hraness/coral/page";
import { useState, type FormEvent } from "react";
import "./style.css";

interface Item {
  id: number;
  text: string;
  done: boolean;
}

export default function App() {
  // Reads api/items, and reads it again whenever the app's data changes, whoever changed it.
  const items = useData<Item[]>("items");
  const [text, setText] = useState("");

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    await api("items", { body: { text } });
    setText("");
  };

  return (
    <main>
      <h1>${escapeJsx(name)}</h1>
      <form onSubmit={add}>
        <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Add an item" autoFocus />
      </form>
      {items.error && <p className="error">{items.error.message}</p>}
      <ul>
        {items.data?.map((item) => (
          <li key={item.id}>
            <label>
              <input type="checkbox" checked={item.done} onChange={() => api(\`items/\${item.id}\`, { method: "PATCH", body: { done: !item.done } })} />
              {item.text}
            </label>
            <button className="c-button" onClick={() => api(\`items/\${item.id}\`, { method: "DELETE" })}>Remove</button>
          </li>
        ))}
      </ul>
      {items.data?.length === 0 && <p className="empty">Nothing yet.</p>}
    </main>
  );
}
`;
}

const PAGE_ONLY_TEMPLATE = `import { useState } from "react";
import "./style.css";

// A page with no server keeps nothing: it starts fresh each time it opens.
// Run \`oh-board app new\` without --no-server for an app that keeps data.
export default function App() {
  const [count, setCount] = useState(0);
  return (
    <main>
      <h1>NAME</h1>
      <button className="c-button" onClick={() => setCount(count + 1)}>Clicked {count} times</button>
    </main>
  );
}
`;

const STYLE_TEMPLATE = `/* OH's look comes first: its dark colours and fonts are variables such as var(--text),
   var(--muted), var(--accent), var(--panel), var(--line) and var(--radius). Use them rather than
   fixed colours, so the app looks like part of OH. */
main { max-width: 640px; margin: 0 auto; padding: 28px 20px; }
h1 { font-size: 18px; margin: 0 0 16px; }
form input { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
ul { list-style: none; padding: 0; margin: 16px 0; }
li { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--line); }
li label { display: flex; align-items: center; gap: 8px; }
.empty { color: var(--muted); }
.error { color: var(--danger); }
`;

function htmlTemplate(name: string, server: boolean): string {
  const script = server
    ? `<script type="module">
  import { api, onChange } from "@hraness/coral/page";

  const list = document.getElementById("items");
  async function load() {
    const items = await api("items");
    list.replaceChildren(...items.map((item) => Object.assign(document.createElement("li"), { textContent: item.text })));
  }
  document.getElementById("add").addEventListener("submit", async (event) => {
    event.preventDefault();
    const input = event.target.elements.text;
    if (!input.value.trim()) return;
    await api("items", { body: { text: input.value } });
    input.value = "";
  });
  // Read again whenever the app's data changes, whoever changed it.
  onChange(load);
  load();
</script>`
    : `<script type="module">
  // A page with no server keeps nothing: it starts fresh each time it opens.
</script>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)}</title>
<style>
  main { max-width: 640px; margin: 0 auto; padding: 28px 20px; }
  h1 { font-size: 18px; margin: 0 0 16px; }
  input { width: 100%; padding: 8px 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--panel); }
  ul { padding-left: 18px; }
</style>
</head>
<body>
<main>
  <h1>${escapeHtml(name)}</h1>
${server ? `  <form id="add"><input name="text" placeholder="Add an item" autofocus></form>\n  <ul id="items"></ul>\n` : ""}</main>
${script}
</body>
</html>
`;
}

// ---- check

async function check(ctx: AppCommandContext, folder: string, json: boolean): Promise<number> {
  const report = await checkApp(folder, { worker: ctx.runtime?.worker });
  if (json) {
    ctx.print(JSON.stringify(report));
    return report.problems.length ? 1 : 0;
  }
  const app = report.app;
  if (app) {
    const parts = [report.page ? `page ${report.page}${report.pageMs !== undefined ? ` (built in ${report.pageMs} ms)` : ""}` : "no page", report.server ? `server ${report.server}${report.serverMs !== undefined ? ` (loaded in ${report.serverMs} ms)` : ""}` : "no server"];
    ctx.print(`${app.id}: ${app.name}. ${parts.join(", ")}.`);
  }
  if (report.unknown.length) ctx.print(`coral.json has fields this OH doesn't know, which it ignores: ${report.unknown.join(", ")}.`);
  if (report.output.length) ctx.print(`What the server printed as it loaded:\n${report.output.map((l) => `  ${l}`).join("\n")}`);
  if (!report.problems.length) {
    ctx.print("No problems.");
    return 0;
  }
  for (const p of report.problems) ctx.print(`\n${SOURCE[p.source]}: ${p.message}${p.detail && p.detail !== p.message ? `\n${indent(p.detail)}` : ""}`);
  return 1;
}

const SOURCE = { app: "coral.json", server: "The server", build: "The page's build", page: "The page" } as const;
const indent = (text: string) => text.split("\n").map((l) => `    ${l}`).join("\n");

// ---- logs

function logs(ctx: AppCommandContext, roots: { apps: string; data: string }, folder: string, values: Values): number {
  const app = readApp(folder);
  const limit = typeof values.limit === "string" ? Number(values.limit) : 50;
  if (!Number.isInteger(limit) || limit < 1) throw new AppError("--limit takes a number of entries, such as 50.");
  const entries = readLog(dataFolder(folder, app.id, roots.data, roots.apps), limit);
  if (values.json === true) {
    ctx.print(JSON.stringify(entries));
    return 0;
  }
  if (!entries.length) {
    ctx.print(`${app.name} has logged nothing yet. Its log keeps what its server prints and the errors it and its pages hit, while OH or a command runs it.`);
    return 0;
  }
  for (const e of entries) {
    const head = `${e.at.slice(11, 19)} ${ago(e.at)}${e.via === "command" ? " (command)" : ""}${e.problem ? ` ${SOURCE[e.problem]}` : ""}${e.level === "log" || e.level === "info" ? "" : ` ${e.level}`}`;
    ctx.print(`${head}: ${e.text}${e.page ? ` (on ${e.page})` : ""}${e.detail && e.detail !== e.text ? `\n${indent(e.detail)}` : ""}`);
  }
  return 0;
}

// ---- call

/** Who made a call from this command: the agent the environment names, or the person. */
export function callerOf(who: AppCommandContext["who"], env: Record<string, string | undefined>): Caller {
  return {
    kind: who.by.kind === "agent" ? "agent" : "human",
    via: "command",
    ...(who.by.app ? { app: who.by.app } : {}),
    ...(who.session ? { session: who.session } : {}),
    ...(env.OH_SESSION_ID ? { ohSession: env.OH_SESSION_ID } : {}),
  };
}

const TEXT_TYPE = /^(?:text\/|application\/(?:json|xml|javascript|[\w.+-]+\+(?:json|xml))\b)/i;

/**
 * Whether an answer with no type is text: UTF-8 with no NUL bytes. A server's `new Response("ok")`
 * names no type of its own (Bun adds one only as it serves it), so the bytes have to say.
 */
function looksLikeText(body: Uint8Array): boolean {
  const head = body.subarray(0, 1 << 20);
  if (head.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: body.byteLength > head.byteLength });
    return true;
  } catch {
    return false;
  }
}

async function call(ctx: AppCommandContext, roots: { apps: string; data: string }, folder: string, args: string[], values: Values): Promise<number> {
  const [method, path, bodyArg] = args;
  if (!method || !path) throw new AppError(`call needs a method and a path under api/: oh-board app call ${readApp(folder).id} GET items`);
  if (!/^[A-Za-z]+$/.test(method)) throw new AppError(`${method} is not a method. Use GET, POST, PUT, PATCH or DELETE.`);
  let body: Uint8Array | string | undefined;
  if (bodyArg === "-") body = await ctx.readStdin(16 * 1024 * 1024);
  else if (bodyArg !== undefined) body = bodyArg;
  let type = typeof values.type === "string" ? values.type : undefined;
  if (!type && body !== undefined) {
    const text = typeof body === "string" ? body : new TextDecoder().decode(body.subarray(0, 1 << 20));
    try {
      JSON.parse(text);
      type = "application/json";
    } catch {
      type = "text/plain; charset=utf-8";
    }
  }
  const app = readApp(folder);
  const result = await callApp(
    folder,
    { method, path, body: body as BodyInit | undefined, headers: type ? { "content-type": type } : {}, caller: callerOf(ctx.who, ctx.env) },
    {
      dataRoot: roots.data,
      appsRoot: roots.apps,
      worker: ctx.runtime?.worker,
      host: { post: poster(ctx, folder) },
      onLog: (level, text, detail) => ctx.warn(`[${app.id}${level === "log" || level === "info" ? "" : ` ${level}`}] ${text}${detail && detail !== text ? `\n${indent(detail)}` : ""}`),
    },
  );
  const contentType = result.headers.get("content-type") ?? "";
  const isText = !result.body.byteLength || (contentType ? TEXT_TYPE.test(contentType) : looksLikeText(result.body));
  const text = isText ? new TextDecoder().decode(result.body) : "";
  if (typeof values.out === "string") {
    writeFileSync(resolve(ctx.cwd, values.out), result.body);
    ctx.warn(`Wrote ${result.body.byteLength} bytes to ${values.out}.`);
  } else if (values.json === true) {
    let parsed: unknown = text;
    if (/json/i.test(contentType)) {
      try {
        parsed = JSON.parse(text);
      } catch {
        // as text
      }
    }
    ctx.print(JSON.stringify({ status: result.status, type: contentType || null, body: isText ? parsed : { bytes: result.body.byteLength } }));
  } else if (isText) {
    if (text) ctx.print(text);
  } else ctx.print(`(${result.body.byteLength} bytes of ${contentType || "data"}: save them with --out FILE)`);
  if (result.status >= 400) {
    if (values.json !== true) ctx.warn(`HTTP ${result.status}${result.problem?.detail ? `\n${result.problem.detail}` : ""}`);
    return 1;
  }
  return 0;
}

// ---- serve

async function serve(ctx: AppCommandContext, roots: { apps: string; data: string }, folder: string, values: Values): Promise<number> {
  const json = values.json === true;
  const line = (value: object) => ctx.print(JSON.stringify(value));
  const port = typeof values.port === "string" ? Number(values.port) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new AppError("--port takes a port number.");
  const onEvent = (event: AppEvent) => {
    if (json) {
      // OH reads these: a problem to show on the app's tab, its clearing, and a new name or icon.
      if (event.type === "problem") line({ event: "problem", source: event.problem.source, message: event.problem.message });
      else if (event.type === "fixed") line({ event: "fixed", source: event.source });
      else if (event.type === "app") line({ event: "app", app: event.app });
      return;
    }
    if (event.type === "log") ctx.print(`${event.level === "log" || event.level === "info" ? event.text : `${event.level}: ${event.text}`}${event.detail ? `\n${indent(event.detail)}` : ""}`);
    else if (event.type === "problem") ctx.warn(`${SOURCE[event.problem.source]}: ${event.problem.message}`);
    else if (event.type === "fixed") ctx.warn(`${SOURCE[event.source]}: fixed.`);
    else if (event.type === "reload") ctx.warn("(changed on disk: open pages reloaded)");
  };
  const served = await serveApp(folder, {
    dataRoot: roots.data,
    appsRoot: roots.apps,
    port,
    modules: ctx.runtime?.modules,
    worker: ctx.runtime?.worker,
    host: { post: poster(ctx, folder) },
    onEvent,
  });
  if (json) line({ url: served.url, port: served.port, app: served.app, data: served.data, problems: served.problems().map(({ source, message }) => ({ source, message })) });
  else ctx.print(`${served.app.name} is at ${served.url}\nIts data is in ${served.data}. Edits to its folder show at once.\nStop with Control-C.`);
  await (ctx.until ??
    new Promise<void>((resolve) => {
      process.once("SIGINT", () => resolve());
      process.once("SIGTERM", () => resolve());
      if (json) {
        // A parent that started us with --json stops us by closing standard input.
        process.stdin.on("end", () => resolve());
        process.stdin.on("close", () => resolve());
        process.stdin.resume();
      }
    }));
  await served.stop();
  return 0;
}

// ---- coral.post

/** How many posts an app may make in an hour, so one on a timer can't bury For you. A named post replaces itself, so it may post more. */
const POSTS_AN_HOUR = { new: 10, named: 60 };

/** Who Board credits for an app's post: whoever made the call it came from, or the app itself. */
export function postedBy(caller: Caller | null): Principal {
  if (!caller) return { kind: "automation", app: "oh-board", via: "app" };
  if (caller.kind === "agent") {
    const provider = caller.app === "claude-code" ? "anthropic" : caller.app === "codex" ? "openai" : undefined;
    return { kind: "agent", ...(provider ? { provider } : {}), ...(caller.app && /^[a-z][a-z0-9-]{0,39}$/.test(caller.app) ? { app: caller.app } : {}), via: "app" };
  }
  return { kind: "human", app: "oh-board", via: "app" };
}

/** `coral.post` for the app in `folder`: a title with an address, Markdown or a page of HTML, kept as a post under the app's name. */
export function poster(ctx: Pick<AppCommandContext, "owner" | "commit">, folder: string): HostFunctions[string] {
  const recent: { at: number; named: boolean }[] = [];
  return async (input: unknown, { app, caller }: { app: AppInfo; caller: Caller | null }): Promise<Posted> => {
    if (!input || typeof input !== "object") throw new AppError("coral.post takes { title, why?, url | markdown | html, name?, open? }.");
    const p = input as Record<keyof AppPost, unknown>;
    const text = (key: keyof AppPost) => {
      const v = p[key];
      if (v !== undefined && typeof v !== "string") throw new AppError(`coral.post: "${key}" must be text.`);
      return v;
    };
    const title = text("title");
    const why = text("why");
    const url = text("url");
    const markdown = text("markdown");
    const html = text("html");
    const name = text("name")?.trim().toLowerCase();
    const given = [url, markdown, html].filter((v) => v !== undefined).length;
    if (given !== 1) throw new AppError("coral.post needs exactly one of url, markdown or html.");

    const now = Date.now();
    while (recent.length && now - recent[0]!.at > 36e5) recent.shift();
    const named = name !== undefined;
    if (recent.filter((r) => r.named === named).length >= (named ? POSTS_AN_HOUR.named : POSTS_AN_HOUR.new))
      throw new AppError(named ? `${app.name} posted ${POSTS_AN_HOUR.named} versions in the last hour, the most it may.` : `${app.name} made ${POSTS_AN_HOUR.new} new posts in the last hour, the most it may. Give a post a name to keep one current instead.`);

    let kind: PostKind;
    let address: string | undefined;
    let files: GatheredFile[] = [];
    if (url !== undefined) {
      const a = addressKind(url, ctx.owner());
      if (!a) throw new AppError(`coral.post: not a web address: ${url.slice(0, 200)}`);
      kind = a.kind;
      address = a.url;
    } else {
      const data = new TextEncoder().encode((markdown ?? html)!);
      if (data.byteLength > LIMITS.fileBytes) throw new AppError(`coral.post: a page is at most ${LIMITS.fileBytes / 1e6} MB.`);
      files = [asFile(markdown !== undefined ? "index.md" : "index.html", data)];
      const refused = credentialIn(files);
      if (refused) throw new AppError(`coral.post: ${refused.replace(/^index\.(?:md|html):(\d+) holds/, "line $1 of the post holds")}`);
      kind = "file";
    }
    const by = postedBy(caller);
    const e = newEnvelope(by, caller?.session, folder);
    let checked;
    try {
      const { id: _id, at: _at, by: _by, session: _session, folder: _folder, ...rest } = checkPost({
        id: e.id, at: e.at, by: e.by, session: e.session, kind, title: title ?? "", why, url: address, name,
        scope: placeOf(folder).scope, place: app.name, files: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
        open: p.open === true, ohSession: caller?.ohSession,
      });
      checked = rest;
    } catch (error) {
      throw new AppError(`coral.post: ${(error as Error).message.replace(/--why/g, "why").replace(/--title "[^"]*"/g, "title")}`);
    }
    const applied = await ctx.commit({ ...e, kind: "post", post: checked }, files);
    recent.push({ at: now, named });
    const thread = threadOf(e.id, checked.name, checked.scope);
    return { id: e.id, handedIn: !applied, thread, ...postLink(applied?.kind === "post" ? applied.shareThread ?? thread : thread, checked.title) };
  };
}
