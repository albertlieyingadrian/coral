/**
 * Serves one app on 127.0.0.1: its pages, its server's `api/`, and what every page shares under
 * `coral/`: React, the UI kit, the page helpers, OH's look and an event stream.
 *
 * - Each app gets a server and a port of its own, so pages of different apps are different
 *   origins and can't reach each other, Sponge or OH.
 * - Every address is under a random path made for this run, the Host must name this server, and a
 *   call that changes something must come from the app's own page (`refusal` in ../serve.ts).
 * - A page runs under a policy that allows only its own scripts: the ones in its folder, and inline
 *   scripts and handlers written in its own HTML. It reaches nothing outside its own server.
 * - Cookies are dropped both ways, since every port on 127.0.0.1 shares them.
 * - Editing is live. The folder is watched: a change rebuilds the page, restarts the server and
 *   reloads open pages once the new code is ready. Loading a page also looks at the folder first,
 *   so a reload shows what is on disk even when an event was missed.
 * - Pages hear when the app's data changes, whether the app's server, another page or an agent's
 *   `oh-sponge app call` wrote it.
 */
import type { BunPlugin, Server } from "bun";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { refusal } from "../serve.ts";
import { SERVER_ENTRIES, dataFolder, pageEntry, readApp, serverEntry, type AppInfo, type HostFunctions } from "./contract.ts";
import { importPlace, rootsOf, shortPath } from "./imports.ts";
import { AppLog, type ProblemSource } from "./log.ts";
import { decodeEntities, safeMarkdown } from "./markdown.ts";
import { EXTERNAL, IMPORTS, runtimeModules, startModules, type RuntimeModules } from "./modules.ts";
import type { Level } from "./protocol.ts";
import { AppRunner } from "./runner.ts";
import { jsonResponse, messageOf } from "./util.ts";

export interface ServeAppOptions {
  /** Where apps keep their data. Each app gets a folder in it. */
  dataRoot: string;
  /** The apps folder. An app directly in it keeps its data under its id; any other gets a folder of its own. */
  appsRoot?: string;
  port?: number;
  /** The secret path segment; a random one by default. */
  secret?: string;
  /** The page runtime, ready-made in a release build. Run from source, it is built on first use. */
  modules?: RuntimeModules;
  /** The worker module that runs the app's server. */
  worker?: string | URL;
  /** How long a call may hold the server's thread before it is restarted, in milliseconds. */
  hangMs?: number;
  /** Watch the folder and reload open pages after an edit. On by default. */
  watch?: boolean;
  /** What the app's server may ask of its host, such as `post`. */
  host?: HostFunctions;
  /** Keep the app's log in its data folder, for `oh-sponge app logs`. On by default. */
  log?: boolean;
  /** Everything that happens: what the server printed, problems, data changes and reloads. */
  onEvent?(event: AppEvent): void;
}

/** Something wrong with the app now. */
export interface Problem {
  source: ProblemSource;
  message: string;
  /** A stack, or a build's full output. */
  detail?: string;
  /** For a page's problem: which page. */
  page?: string;
  at: string;
}

export type AppEvent =
  | { type: "log"; level: Level; text: string; detail?: string }
  | { type: "problem"; problem: Problem }
  | { type: "fixed"; source: ProblemSource }
  | { type: "changed" }
  | { type: "reload" }
  | { type: "app"; app: AppInfo };

export interface ServedApp {
  /** The app's address, with its secret. */
  readonly url: string;
  readonly port: number;
  readonly secret: string;
  /** The app as its coral.json last read. */
  readonly app: AppInfo;
  /** The app's data folder. */
  readonly data: string;
  /** What is wrong now, if anything. */
  problems(): Problem[];
  /** Look at the folder now, as after an edit. */
  refresh(): Promise<void>;
  stop(): Promise<void>;
}

/** The kinds of file a page may load from its folder. Anything else, such as TypeScript or a store, is not served. */
const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

/** A change to one of these restarts the app's server, unless it is in `ui/`, which holds only the page's code. */
const CODE = /\.(?:[cm]?[jt]sx?|json)$/i;
const serverCode = (rel: string) => CODE.test(rel) && !rel.startsWith("ui/");
/** How many files a look at the folder counts, at most. */
const SNAPSHOT_LIMIT = 5_000;
const CODE_DEBOUNCE_MS = 80;
const DATA_DEBOUNCE_MS = 100;
const BODY_LIMIT = 64 * 1024 * 1024;
const MARKDOWN_LIMIT = 1024 * 1024;
const PAGE_PROBLEMS_A_MINUTE = 30;

const SECURITY: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

/**
 * What a page may run and reach: its own server only. Scripts are its own files, plus the inline
 * scripts and handlers its HTML was written with (the nonce and the handlers' hashes).
 */
function pagePolicy(nonce: string, handlers: string[]): string {
  const hashes = handlers.length ? ` 'unsafe-hashes' ${handlers.map((h) => `'sha256-${h}'`).join(" ")}` : "";
  return [
    "default-src 'none'",
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'${hashes}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/** Anything else the server sends, such as an answer from `api/`, runs no script even if it is HTML. */
const FILE_POLICY = "default-src 'none'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; sandbox; frame-ancestors 'self'";

function withSecurity(headers: Headers, policy: string): Headers {
  for (const [k, v] of Object.entries(SECURITY)) headers.set(k, v);
  if (!headers.has("Content-Security-Policy")) headers.set("Content-Security-Policy", policy);
  return headers;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const sha256 = (data: string | Uint8Array, encoding: "hex" | "base64") => createHash("sha256").update(data).digest(encoding);

/** A path the watcher and the look at the folder skip: hidden files and folders, and node_modules. */
function ignored(rel: string): boolean {
  return rel.split(/[\\/]/).some((s) => s.startsWith(".") || s === "node_modules");
}

/** Every file in the folder with its size and time, up to SNAPSHOT_LIMIT. Links to folders are not followed. */
function snapshotOf(folder: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string, prefix: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (files.size >= SNAPSHOT_LIMIT) return;
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(join(dir, e.name), rel);
      else if (e.isFile() || e.isSymbolicLink()) {
        try {
          const st = statSync(join(dir, e.name));
          if (st.isFile()) files.set(rel, `${st.size}:${st.mtimeMs}:${st.ino}`);
        } catch {
          // a link to nothing
        }
      }
    }
  };
  walk(folder, "");
  return files;
}

function changedBetween(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [rel, sig] of after) if (before.get(rel) !== sig) changed.push(rel);
  for (const rel of before.keys()) if (!after.has(rel)) changed.push(rel);
  return changed;
}

// ---- Building a page from ui/main.tsx.

export interface Built {
  id: string;
  files: Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>;
  styles: string[];
  entry: string;
  /** The modules under `coral/` the entry needs before it runs. */
  runtime: string[];
}

/**
 * What a page may import: React, React DOM and coral's modules, which come from the page's import
 * map, and files in its own folder, so a copy of the folder works on its own. A package that
 * happens to be installed somewhere above the folder is refused like any other.
 */
function pagePlugin(folder: string): BunPlugin {
  const roots = rootsOf(folder);
  const inside = (path: string) => roots.some((r) => path === r || path.startsWith(r + sep));
  /** Where an import is written, as file:line:column, since a plugin's error has no place of its own. */
  const at = (importer: string, spec: string) => {
    const file = shortPath(roots, importer) || "the page";
    try {
      return file + importPlace(readFileSync(importer, "utf8"), spec);
    } catch {
      return file;
    }
  };
  return {
    name: "coral-page",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const spec = args.path;
        if (EXTERNAL.includes(spec)) return { path: spec, external: true };
        // Addresses (https:, data:) and node: or bun: modules are the bundler's to judge.
        if (/^[a-z][a-z0-9+.-]*:/i.test(spec)) return undefined;
        if (spec.startsWith(".") || spec.startsWith("/")) {
          const target = resolve(args.importer ? dirname(args.importer) : folder, spec);
          let real = target;
          try {
            real = realpathSync(target);
          } catch {
            // not a file as written, such as "./util" for util.ts
          }
          if (!inside(target) || !inside(real)) throw new Error(`${at(args.importer, spec)}: "${spec}" is outside the app's folder. A page imports files in its own folder, so a copy of the folder works on its own.`);
          return undefined;
        }
        throw new Error(`${at(args.importer, spec)}: "${spec}" is not something a page can import. A page imports ${EXTERNAL.join(", ")}, and files in its app's folder.`);
      });
    },
  };
}

/** Build a page's entry into modules served under `<prefix>/coral/build/<id>/`. */
export async function buildPage(folder: string, entry: string, prefix: string): Promise<Built | { error: string; detail: string }> {
  const id = randomBytes(6).toString("hex");
  let result: Awaited<ReturnType<typeof Bun.build>>;
  try {
    result = await Bun.build({
      entrypoints: [join(folder, entry)],
      target: "browser",
      format: "esm",
      splitting: true,
      sourcemap: "linked",
      minify: false,
      publicPath: `${prefix}/coral/build/${id}/`,
      naming: { entry: "[name].[ext]", chunk: "chunk-[hash].[ext]", asset: "[name]-[hash].[ext]" },
      define: { "process.env.NODE_ENV": '"production"' },
      jsx: { runtime: "automatic", importSource: "react", development: false },
      plugins: [pagePlugin(folder)],
      throw: false,
    });
  } catch (error) {
    return { error: messageOf(error), detail: String((error as Error)?.stack ?? error) };
  }
  if (!result.success) return describeBuild(result.logs, folder, entry);
  const files: Built["files"] = new Map();
  const styles: string[] = [];
  let main = "";
  for (const o of result.outputs) {
    const name = o.path.replace(/^\.\//, "");
    files.set(name, { bytes: new Uint8Array(await o.arrayBuffer()), type: o.type });
    if (o.kind === "entry-point") main = name;
    else if (o.kind !== "sourcemap" && name.endsWith(".css")) styles.push(name);
  }
  // What the entry imports from the import map. Its own files are inside it, apart from chunks it
  // loads later, so these are all it waits for.
  const code = main ? new TextDecoder().decode(files.get(main)!.bytes) : "";
  const imported = code ? new Bun.Transpiler({ loader: "js" }).scanImports(code).filter((i) => i.kind === "import-statement").map((i) => i.path) : [];
  return { id, files, styles, entry: main, runtime: startModules(imported) };
}

type BuildLog = Awaited<ReturnType<typeof Bun.build>>["logs"][number];
/** A failed build said the way an agent can act on: each error with its file, line and source line. */
function describeBuild(logs: BuildLog[], folder: string, entry: string): { error: string; detail: string } {
  const roots = rootsOf(folder);
  const errors = logs.filter((l) => l.level === "error");
  const said = (errors.length ? errors : logs).slice(0, 20).map((l) => {
    const p = l.position;
    // The page plugin's refusals carry their own place.
    if (/^[^\s:]+:\d+:\d+: |^the page: /.test(l.message)) return { first: l.message, full: l.message };
    const file = (p?.file && shortPath(roots, p.file)) || entry;
    const where = p && p.line > 0 ? `${file}:${p.line}:${p.column}` : file;
    let text = l.message.replace(/\s*Maybe you need to "bun install"\?/, "");
    const specifier = "specifier" in l ? String(l.specifier) : "";
    if (/^Could not resolve/.test(text) && specifier && !specifier.startsWith(".") && !specifier.startsWith("/"))
      text = `"${specifier}" is not something a page can import. A page imports ${EXTERNAL.join(", ")}, and files in its app's folder.`;
    return { first: `${where}: ${text}`, full: `${where}: ${text}${p?.lineText?.trim() ? `\n    ${p.lineText.trim()}` : ""}` };
  });
  if (!said.length) return { error: `${entry} did not build.`, detail: `${entry} did not build, and the builder said nothing more.` };
  return { error: said[0]!.first.slice(0, 500), detail: said.map((s) => s.full).join("\n\n") };
}

// ---- Pages.

/** What every page gets first: the app's details, OH's look, the import map and the live module. */
function runtimeHead(app: AppInfo, prefix: string, nonce: string): string {
  const imports = Object.fromEntries(Object.entries(IMPORTS).map(([name, file]) => [name, `${prefix}/coral/${file}`]));
  return [
    `<meta name="coral-app" content="${escapeHtml(JSON.stringify(app))}">`,
    `<link rel="stylesheet" href="${prefix}/coral/tokens.css">`,
    `<script type="importmap" nonce="${nonce}">${JSON.stringify({ imports }).replace(/</g, "\\u003c")}</script>`,
    `<script type="module" nonce="${nonce}" src="${prefix}/coral/live.js"></script>`,
  ].join("\n");
}

/** Give the page's own scripts the nonce, collect its handlers' hashes, and put the runtime first in its head. */
function rewritePage(html: string, head: string, nonce: string): { html: string; handlers: string[] } {
  const handlers = new Set<string>();
  let placed = false;
  const out = new HTMLRewriter()
    .on("head", {
      element(el) {
        if (placed) return;
        el.prepend(head, { html: true });
        placed = true;
      },
    })
    .on("script", {
      element(el) {
        el.setAttribute("nonce", nonce);
      },
    })
    .on("*", {
      element(el) {
        for (const [name, value] of el.attributes) if (/^on[a-z]/i.test(name)) handlers.add(sha256(decodeEntities(value), "base64"));
      },
    })
    .transform(html);
  if (placed) return { html: out, handlers: [...handlers] };
  // A page with no <head>: the runtime goes first, after the doctype and <html> when there are any.
  const at = /^(?:\s*<!doctype[^>]*>)?(?:\s*<html[^>]*>)?/i.exec(out)![0].length;
  return { html: out.slice(0, at) + head + out.slice(at), handlers: [...handlers] };
}

function shell(app: AppInfo, prefix: string, nonce: string, title: string, body: string, extraHead = ""): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
${runtimeHead(app, prefix, nonce)}
${extraHead}</head>
<body>${body}</body>
</html>
`;
}

const NOTICE_STYLE = `<style>.coral-notice{max-width:760px;margin:48px auto;padding:0 20px}.coral-notice h1{font-size:17px;margin:0 0 10px}.coral-notice p{color:var(--muted)}.coral-notice pre{white-space:pre-wrap;background:var(--panel);border:1px solid var(--line);border-radius:var(--radius);padding:12px;font:12px/1.5 var(--mono);color:var(--danger);overflow:auto}</style>\n`;

function notice(title: string, text: string, detail?: string): string {
  return `<main class="coral-notice"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>${detail ? `<pre>${escapeHtml(detail)}</pre>` : ""}</main>`;
}

// ---- The server.

/** Serve the app in `folder`. Throws an AppError when the folder is not an app. */
export async function serveApp(folderPath: string, options: ServeAppOptions): Promise<ServedApp> {
  const folder = resolve(folderPath);
  let app = readApp(folder);
  const realFolder = realpathSync(folder);
  const data = dataFolder(folder, app.id, options.dataRoot, options.appsRoot);
  try {
    mkdirSync(data, { recursive: true, mode: 0o700 });
  } catch {
    // Read-only here: the server opens its store to read, and nothing is logged.
  }
  const secret = options.secret ?? randomBytes(16).toString("hex");
  const prefix = `/${secret}`;
  const log = options.log === false ? null : new AppLog(data, "page");
  const emit = (event: AppEvent) => {
    try {
      options.onEvent?.(event);
    } catch {
      // a listener's error is not the app's
    }
  };

  // ---- Problems and the event stream.

  const problems = new Map<ProblemSource, Problem>();
  const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();

  const broadcast = (event: string, value: unknown) => {
    const bytes = encoder.encode(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
    for (const c of clients) {
      try {
        c.enqueue(bytes);
      } catch {
        clients.delete(c);
      }
    }
  };

  const setProblem = (source: ProblemSource, message: string, detail?: string, page?: string) => {
    const before = problems.get(source);
    const problem: Problem = { source, message, ...(detail ? { detail } : {}), ...(page ? { page } : {}), at: new Date().toISOString() };
    problems.set(source, problem);
    if (before && before.message === message && before.detail === problem.detail) return;
    log?.add({ level: "error", text: message, problem: source, detail, page });
    emit({ type: "problem", problem });
    if (source === "server" || source === "app") broadcast("problem", { source, message });
  };

  const clearProblem = (source: ProblemSource) => {
    if (!problems.delete(source)) return;
    emit({ type: "fixed", source });
    broadcast("fixed", { source });
  };

  let changedTimer: ReturnType<typeof setTimeout> | undefined;
  const dataChanged = (delay = 30) => {
    if (changedTimer) return;
    changedTimer = setTimeout(() => {
      changedTimer = undefined;
      broadcast("changed", {});
      emit({ type: "changed" });
    }, delay);
  };

  // ---- The app's server.

  let runner: AppRunner | null = null;
  let runnerEntry: string | null = null;

  const makeRunner = (entry: string) =>
    new AppRunner({
      folder,
      entry: join(folder, entry),
      app,
      data,
      worker: options.worker,
      hangMs: options.hangMs,
      host: options.host,
      onLog: (level, text, detail) => {
        log?.add({ level, text, ...(detail ? { detail } : {}) });
        emit({ type: "log", level, text, ...(detail ? { detail } : {}) });
      },
      onChanged: () => dataChanged(),
      onProblem: (problem) => (problem ? setProblem("server", problem.message, problem.detail) : clearProblem("server")),
    });

  const startServer = async () => {
    const entry = serverEntry(folder);
    if (entry === runnerEntry && runner) return false;
    const before = runner;
    runner = null;
    runnerEntry = entry;
    await before?.stop();
    if (!entry) {
      clearProblem("server");
      return true;
    }
    runner = makeRunner(entry);
    await runner.start();
    return true;
  };

  // ---- The page.

  let builds: Built[] = [];
  const rebuild = async () => {
    const entry = pageEntry(folder);
    if (!entry || entry.endsWith(".html")) {
      builds = [];
      clearProblem("build");
      return;
    }
    const out = await buildPage(folder, entry, prefix);
    if ("error" in out) {
      builds = [];
      setProblem("build", out.error, out.detail);
      return;
    }
    builds = [out, ...builds].slice(0, 3);
    clearProblem("build");
  };

  // ---- Looking at the folder.

  let snapshot = snapshotOf(folder);
  let stopped = false;
  let queue: Promise<void> = Promise.resolve();

  const look = async () => {
    if (stopped) return;
    const now = snapshotOf(folder);
    const changed = changedBetween(snapshot, now);
    if (!changed.length) return;
    snapshot = now;
    try {
      const next = readApp(folder);
      clearProblem("app");
      if (JSON.stringify(next) !== JSON.stringify(app)) {
        app = next;
        emit({ type: "app", app });
        broadcast("app", app);
      }
    } catch (error) {
      setProblem("app", messageOf(error));
    }
    if (!(await startServer()) && runner && changed.some(serverCode)) await runner.restart({ app });
    await rebuild();
    if (stopped) return;
    clearProblem("page");
    broadcast("reload", {});
    emit({ type: "reload" });
  };

  const refresh = () => {
    const next = queue.then(look);
    queue = next.catch(() => {});
    return next;
  };

  await startServer();
  await rebuild();

  // ---- Watching.

  let codeWatcher: FSWatcher | null = null;
  let dataWatcher: FSWatcher | null = null;
  let codeTimer: ReturnType<typeof setTimeout> | undefined;
  let rewatchTimer: ReturnType<typeof setTimeout> | undefined;

  const watchCode = () => {
    if (stopped || options.watch === false) return;
    try {
      codeWatcher = watch(folder, { recursive: true }, (_event, name) => {
        if (name && ignored(String(name))) return;
        clearTimeout(codeTimer);
        codeTimer = setTimeout(() => void refresh().catch(() => {}), CODE_DEBOUNCE_MS);
      });
      codeWatcher.on("error", () => {
        codeWatcher?.close();
        codeWatcher = null;
        rewatchTimer = setTimeout(watchCode, 1_000);
      });
    } catch {
      codeWatcher = null;
      rewatchTimer = setTimeout(watchCode, 2_000);
    }
  };

  const watchData = () => {
    if (stopped || options.watch === false) return;
    try {
      dataWatcher = watch(data, { recursive: true }, (_event, name) => {
        const rel = String(name ?? "");
        if (rel && (ignored(rel) || rel.endsWith("-shm"))) return;
        dataChanged(DATA_DEBOUNCE_MS);
      });
      dataWatcher.on("error", () => {
        dataWatcher?.close();
        dataWatcher = null;
      });
    } catch {
      // No data folder here: the server's own writes still reach open pages.
      dataWatcher = null;
    }
  };

  // ---- Answering.

  let modules: RuntimeModules | null = options.modules ?? null;
  const etags = new Map<string, string>();
  const getModules = async () => (modules ??= await runtimeModules());

  let port = 0;
  const deny = (status: number, text = status === 404 ? "Not found" : status === 405 ? "Not allowed" : "Forbidden") =>
    new Response(text, { status, headers: withSecurity(new Headers({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }), FILE_POLICY) });

  const pageResponse = (html: string, nonce: string, handlers: string[], status = 200) =>
    new Response(html, {
      status,
      headers: withSecurity(new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": pagePolicy(nonce, handlers) }), ""),
    });

  /** The app's main page: its index.html, the page built from ui/main.tsx, or a notice saying what is wrong. */
  const mainPage = async (): Promise<Response> => {
    const nonce = randomBytes(16).toString("base64");
    const entry = pageEntry(folder);
    const appProblem = problems.get("app");
    if (appProblem && !statSync(folder, { throwIfNoEntry: false })?.isDirectory())
      return pageResponse(shell(app, prefix, nonce, app.name, notice(`${app.name}'s folder is gone`, "Put it back, or close this tab."), NOTICE_STYLE), nonce, [], 404);
    if (entry?.endsWith(".html")) return htmlFile(join(folder, entry), nonce);
    const failed = problems.get("build");
    if (failed) return pageResponse(shell(app, prefix, nonce, `${app.name}: the page did not build`, notice(`${app.name}'s page did not build`, "Fix the file and this page reloads by itself.", failed.detail ?? failed.message), NOTICE_STYLE), nonce, [], 500);
    const built = builds[0];
    if (!entry || !built)
      return pageResponse(shell(app, prefix, nonce, app.name, notice(app.name, "This app has no page. Its server answers at api/. Add index.html or ui/main.tsx to give it one."), NOTICE_STYLE), nonce, []);
    const base = `${prefix}/coral/build/${built.id}/`;
    // Every module the page needs is named up front, so they load together. live.js is in the head already.
    const preload = [`${base}${built.entry}`, ...built.runtime.filter((f) => f !== "live.js").map((f) => `${prefix}/coral/${f}`)];
    const head = [
      ...built.styles.map((s) => `<link rel="stylesheet" href="${escapeHtml(base + s)}">`),
      ...preload.map((href) => `<link rel="modulepreload" href="${escapeHtml(href)}">`),
    ].join("\n");
    const boot = `<script type="module" nonce="${nonce}">import * as page from "${base}${built.entry}";\nimport { mount } from "${prefix}/coral/mount.js";\nmount(page.default);</script>\n`;
    return pageResponse(shell(app, prefix, nonce, app.name, `<div id="root"></div>`, `${head}\n${boot}`), nonce, []);
  };

  const htmlFile = (path: string, nonce = randomBytes(16).toString("base64")): Response => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return deny(404);
    }
    const { html, handlers } = rewritePage(text, runtimeHead(app, prefix, nonce), nonce);
    return pageResponse(html, nonce, handlers);
  };

  /** A file in the app's folder that a page may load, or null. */
  const staticPath = (rel: string): string | null => {
    if (!rel || rel.length > 1024 || rel.includes("\0") || rel.includes("\\")) return null;
    const parts = rel.split("/");
    if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith(".") || p === "node_modules")) return null;
    if (parts.length === 1 && (SERVER_ENTRIES as readonly string[]).includes(rel)) return null;
    if (!Object.hasOwn(TYPES, extname(rel).toLowerCase())) return null;
    try {
      const real = realpathSync(join(folder, rel));
      if (!real.startsWith(realFolder + sep) || !statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  const fileResponse = (request: Request, path: string): Response => {
    const type = TYPES[extname(path).toLowerCase()]!;
    if (type.startsWith("text/html")) return htmlFile(path);
    const st = statSync(path);
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    const headers = withSecurity(new Headers({ "Content-Type": type, "Cache-Control": "no-cache", ETag: etag, "Accept-Ranges": "bytes" }), FILE_POLICY);
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    const file = Bun.file(path);
    // Sound and video seek with ranges.
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get("range") ?? "");
    if (range && (range[1] || range[2])) {
      const size = st.size;
      let start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start >= size || start > end) {
        headers.set("Content-Range", `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
      return new Response(file.slice(start, end + 1), { status: 206, headers });
    }
    return new Response(file, { headers });
  };

  const runtimeFile = async (request: Request, name: string): Promise<Response> => {
    const all = await getModules();
    if (!Object.hasOwn(all, name)) return deny(404);
    const text = all[name]!;
    let etag = etags.get(name);
    if (!etag) etags.set(name, (etag = `"${sha256(text, "hex").slice(0, 32)}"`));
    const headers = withSecurity(new Headers({ "Content-Type": name.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8", "Cache-Control": "no-cache", ETag: etag }), FILE_POLICY);
    if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
    return new Response(text, { headers });
  };

  const buildFile = (rest: string): Response => {
    const slash = rest.indexOf("/");
    const built = builds.find((b) => b.id === rest.slice(0, slash));
    const file = built?.files.get(rest.slice(slash + 1));
    if (!file) return deny(404);
    return new Response(file.bytes, { headers: withSecurity(new Headers({ "Content-Type": file.type, "Cache-Control": "private, max-age=31536000, immutable" }), FILE_POLICY) });
  };

  const eventStream = (request: Request, server: Server<unknown>): Response => {
    server.timeout(request, 0);
    let mine: ReadableStreamDefaultController<Uint8Array> | null = null;
    const leave = () => {
      if (!mine) return;
      clients.delete(mine);
      try {
        mine.close();
      } catch {
        // closed already
      }
      mine = null;
    };
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        mine = controller;
        clients.add(controller);
        let opening = "retry: 1000\n\n";
        for (const p of problems.values()) if (p.source === "server" || p.source === "app") opening += `event: problem\ndata: ${JSON.stringify({ source: p.source, message: p.message })}\n\n`;
        controller.enqueue(encoder.encode(opening));
      },
      cancel: leave,
    });
    request.signal.addEventListener("abort", leave, { once: true });
    return new Response(stream, { headers: withSecurity(new Headers({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store" }), FILE_POLICY) });
  };

  let pageProblems = 0;
  let pageProblemsFrom = Date.now();
  const pageProblem = async (request: Request): Promise<Response> => {
    const now = Date.now();
    if (now - pageProblemsFrom > 60_000) {
      pageProblems = 0;
      pageProblemsFrom = now;
    }
    if (++pageProblems > PAGE_PROBLEMS_A_MINUTE) return new Response(null, { status: 429 });
    const text = await request.text();
    if (text.length > 32_768) return new Response(null, { status: 413 });
    let p: { message?: unknown; stack?: unknown; page?: unknown } = {};
    try {
      p = JSON.parse(text) as typeof p;
    } catch {
      return new Response(null, { status: 400 });
    }
    const message = typeof p.message === "string" && p.message.trim() ? p.message.trim().slice(0, 2_000) : "An error with no message.";
    setProblem("page", message, typeof p.stack === "string" ? p.stack.slice(0, 8_000) : undefined, typeof p.page === "string" ? p.page.slice(0, 300) : undefined);
    return new Response(null, { status: 204 });
  };

  const markdown = async (request: Request): Promise<Response> => {
    const text = await request.text();
    if (text.length > MARKDOWN_LIMIT) return new Response("Over 1 MB of Markdown.", { status: 413 });
    return new Response(safeMarkdown(text), { headers: withSecurity(new Headers({ "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }), FILE_POLICY) });
  };

  const callServer = async (request: Request, path: string, url: URL, server: Server<unknown>): Promise<Response> => {
    const serving = runner;
    if (!serving) return jsonResponse({ error: `${app.name} has no server. Add server.ts to answer calls to api/.` }, 404);
    const headers = new Headers(request.headers);
    for (const name of ["cookie", "host", "referer", "origin"]) headers.delete(name);
    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
    const answer = await serving.call({ method: request.method, path, search: url.search, headers, body, caller: { kind: "human", via: "page" }, signal: request.signal });
    const out = new Headers(answer.headers);
    out.delete("set-cookie");
    if (!out.has("cache-control")) out.set("Cache-Control", "no-store");
    if ((out.get("content-type") ?? "").startsWith("text/event-stream")) server.timeout(request, 0);
    return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: withSecurity(out, FILE_POLICY) });
  };

  const handle = async (request: Request, server: Server<unknown>): Promise<Response> => {
    const url = new URL(request.url);
    const refused = refusal(request, url, port, prefix);
    if (refused) return deny(refused);
    if (url.pathname === prefix) return new Response(null, { status: 308, headers: withSecurity(new Headers({ Location: `${prefix}/${url.search}` }), FILE_POLICY) });
    const path = url.pathname.slice(prefix.length);
    if (path === "/api" || path.startsWith("/api/")) return callServer(request, path, url, server);
    const read = request.method === "GET" || request.method === "HEAD";
    if (path.startsWith("/coral/")) {
      const name = path.slice("/coral/".length);
      if (name === "events" && read) return eventStream(request, server);
      if (name === "app" && read) return jsonResponse({ app, problems: [...problems.values()] });
      if (name === "problem" && request.method === "POST") return pageProblem(request);
      if (name === "markdown" && request.method === "POST") return markdown(request);
      if (name.startsWith("build/") && read) return buildFile(name.slice("build/".length));
      if (read) return runtimeFile(request, name);
      return deny(405);
    }
    if (!read) return deny(405);
    let rel: string;
    try {
      rel = decodeURIComponent(path.slice(1));
    } catch {
      return deny(400, "Bad address");
    }
    if (rel === "" || rel === "index.html") {
      await refresh();
      return mainPage();
    }
    const file = staticPath(rel);
    if (file) {
      if (extname(file).toLowerCase().startsWith(".htm")) await refresh();
      return fileResponse(request, file);
    }
    // A page that routes by address gets its main page for any address the person opens.
    const opening = request.headers.get("sec-fetch-dest") === "document" || (!extname(rel) && (request.headers.get("accept") ?? "").includes("text/html"));
    if (opening) {
      await refresh();
      return mainPage();
    }
    return deny(404);
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: 30,
    maxRequestBodySize: BODY_LIMIT,
    fetch: (request, server) =>
      handle(request, server).catch((error: unknown) => {
        log?.add({ level: "error", text: `The app's host failed a request: ${messageOf(error)}` });
        return deny(500, "Something went wrong serving this app.");
      }),
  });
  port = server.port!;
  watchCode();
  watchData();

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(codeTimer);
    clearTimeout(rewatchTimer);
    clearTimeout(changedTimer);
    codeWatcher?.close();
    dataWatcher?.close();
    for (const c of clients) {
      try {
        c.close();
      } catch {
        // closed already
      }
    }
    clients.clear();
    await queue;
    await runner?.stop();
    runner = null;
    server.stop(true);
    log?.flush();
  };

  return {
    url: `http://127.0.0.1:${port}${prefix}/`,
    port,
    secret,
    get app() {
      return app;
    },
    data,
    problems: () => [...problems.values()],
    refresh,
    stop,
  };
}
