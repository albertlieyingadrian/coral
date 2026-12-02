/**
 * Runs one app's server in a thread of its own.
 *
 * An edit replaces the thread with a fresh one, so the app's code is read again in full. A call
 * that holds the thread is stopped from outside, and a crash takes nothing else down. The app's
 * output reaches the host as log lines and never the program's own output, which carries events.
 */
import type { Database } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join } from "node:path";
import { formatWithOptions } from "node:util";
import { openStore, openStoreToRead, StoreMissingError, storeIsWritable } from "../sqlite.ts";
import { API_VERSION, AppError, type AppPost, type Caller, type Coral, type CoralApp, type Migration, type Posted } from "./contract.ts";
import { checkServerImports } from "./imports.ts";
import { safeMarkdown } from "./markdown.ts";
import type { FromWorker, Level, RequestMessage, StartMessage, ToWorker } from "./protocol.ts";
import { describe, jsonResponse, messageOf, stackOf as fullStack } from "./util.ts";

/** Coral's own source folder. Its frames, and the engine's, are left out of the stacks an app's author reads. */
const RUNTIME = dirname(dirname(import.meta.path));

function stackOf(error: unknown): string | undefined {
  const stack = fullStack(error);
  if (!stack) return undefined;
  return stack
    .split("\n")
    .filter((line) => !/^\s+at /.test(line) || !(line.includes(RUNTIME) || /\((?:node|bun):|\(native\)/.test(line)))
    .join("\n");
}

declare var self: Worker;

function send(message: FromWorker, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

// ---- Output: everything the app prints becomes a log line for the host.

const LINE_LIMIT = 16_384;
const LINES_PER_SECOND = 200;
let budget = LINES_PER_SECOND;
let budgetAt = Date.now();
let dropped = 0;

function emit(level: Level, text: string): void {
  const now = Date.now();
  if (now - budgetAt >= 1000) {
    if (dropped) send({ type: "log", level: "warn", text: `(${dropped} more lines were left out: over ${LINES_PER_SECOND} a second)` });
    dropped = 0;
    budget = LINES_PER_SECOND;
    budgetAt = now;
  }
  if (budget <= 0) {
    dropped++;
    return;
  }
  budget--;
  send({ type: "log", level, text: text.length > LINE_LIMIT ? `${text.slice(0, LINE_LIMIT)}…` : text });
}

const format = (args: unknown[]) => formatWithOptions({ colors: false, depth: 4, breakLength: 120 }, ...args);
for (const level of ["log", "info", "warn", "error", "debug"] as const) console[level] = (...args: unknown[]) => emit(level, format(args));
console.trace = (...args: unknown[]) => emit("debug", `${format(args)}\n${(new Error().stack ?? "").split("\n").slice(2).join("\n")}`);
console.dir = (value: unknown) => emit("log", format([value]));
console.table = (value: unknown) => emit("log", format([value]));

const decoder = new TextDecoder();
const partial: Record<"out" | "err", string> = { out: "", err: "" };
let flushTimer: ReturnType<typeof setTimeout> | undefined;

function flushOutput(): void {
  clearTimeout(flushTimer);
  flushTimer = undefined;
  if (partial.out) emit("log", partial.out);
  if (partial.err) emit("error", partial.err);
  partial.out = partial.err = "";
}

function writer(key: "out" | "err"): typeof process.stdout.write {
  return ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    partial[key] += typeof chunk === "string" ? chunk : chunk instanceof Uint8Array ? decoder.decode(chunk) : String(chunk);
    let at: number;
    while ((at = partial[key].indexOf("\n")) >= 0) {
      emit(key === "out" ? "log" : "error", partial[key].slice(0, at));
      partial[key] = partial[key].slice(at + 1);
    }
    if (partial[key].length > LINE_LIMIT) flushOutput();
    if (partial[key] && !flushTimer) flushTimer = setTimeout(flushOutput, 100);
    const done = typeof encoding === "function" ? encoding : callback;
    if (typeof done === "function") done();
    return true;
  }) as typeof process.stdout.write;
}
process.stdout.write = writer("out");
process.stderr.write = writer("err");

// An error nobody caught is reported and the server keeps going, as a long-running server should.
process.on("uncaughtException", (error) => emit("error", `Uncaught: ${stackOf(error) ?? messageOf(error)}`));
process.on("unhandledRejection", (reason) => emit("error", `Unhandled rejection: ${stackOf(reason) ?? messageOf(reason)}`));

// ---- The app.

let app: CoralApp = {};
const stores = new Map<string, Database>();
const STORE_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;

// ---- Telling open pages about writes.
//
// macOS reports a write to a file only once the program that wrote it closes it, and a store stays
// open for the server's life. So the thread counts its own stores' changes after each call, and
// the host watches the data folder for what other programs write.

const seenChanges = new Map<string, number>();

function changesIn(db: Database): number {
  return (db.query("SELECT total_changes() AS n").get() as { n: number }).n;
}

function noticeWrites(): void {
  let wrote = false;
  for (const [name, db] of stores) {
    try {
      const n = changesIn(db);
      if (n !== seenChanges.get(name)) {
        seenChanges.set(name, n);
        wrote = true;
      }
    } catch {
      // a closed store wrote nothing
    }
  }
  if (wrote) send({ type: "changed" });
}

// ---- Asking the host.

/** Who made the call the code is running for, across its awaits. */
const current = new AsyncLocalStorage<Caller>();
const asked = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
let asks = 0;

function ask(name: string, input: unknown): Promise<unknown> {
  const id = ++asks;
  return new Promise((resolve, reject) => {
    asked.set(id, { resolve, reject });
    send({ type: "host", id, name, input, caller: current.getStore() ?? null });
  });
}

async function post(input: AppPost): Promise<Posted> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new AppError('coral.post() takes { title, why?, url? | markdown? | html?, name? }.');
  let plain: AppPost;
  try {
    plain = structuredClone(input);
  } catch {
    throw new AppError("coral.post() takes plain values: strings and true or false.");
  }
  return (await ask("post", plain)) as Posted;
}

function checkMigrations(migrations: unknown): asserts migrations is Migration[] {
  if (!Array.isArray(migrations)) throw new AppError("coral.store() takes a list of migrations, such as [{ version: 1, up(db) { db.exec(`CREATE TABLE …`) } }].");
  const seen = new Set<number>();
  for (const m of migrations as unknown[]) {
    const { version, up } = (m ?? {}) as Partial<Migration>;
    if (typeof version !== "number" || !Number.isInteger(version) || version < 1 || typeof up !== "function") throw new AppError("Each migration is { version, up(db) { … } }, numbered 1, 2, 3 and so on.");
    if (seen.has(version)) throw new AppError(`Two migrations are numbered ${version}.`);
    seen.add(version);
  }
}

function openAppStore(start: StartMessage, migrations: Migration[], name: string): Database {
  if (typeof name !== "string" || !STORE_NAME.test(name)) throw new AppError(`A store's name takes lowercase letters, digits and dashes, such as "store"; "${String(name)}" does not.`);
  const open = stores.get(name);
  if (open) return open;
  checkMigrations(migrations);
  const path = join(start.data, `${name}.sqlite`);
  let db: Database;
  if (storeIsWritable(path)) db = openStore(path, { migrations });
  else {
    // This program may only read here, such as an agent in a sandbox.
    try {
      const read = openStoreToRead(path, { migrations });
      const newest = Math.max(0, ...migrations.map((m) => m.version));
      if (read.version < newest) {
        read.db.close();
        throw new AppError(`${start.app.name}'s data needs an upgrade, and this program may only read it. Open the app in OH once, then try again.`);
      }
      db = read.db;
    } catch (error) {
      if (!(error instanceof StoreMissingError)) throw error;
      // Nothing is stored yet and nothing may be written: an empty store that refuses writes.
      db = openStore(":memory:", { migrations });
      db.exec("PRAGMA query_only = ON");
    }
  }
  stores.set(name, db);
  try {
    seenChanges.set(name, changesIn(db));
  } catch {
    // counted on the next call
  }
  return db;
}

function coralFor(start: StartMessage): Coral {
  return Object.freeze({
    api: API_VERSION,
    app: Object.freeze({ ...start.app, folder: start.folder, data: start.data }),
    store: (migrations: Migration[], name = "store") => openAppStore(start, migrations, name),
    now: () => new Date(),
    changed: () => send({ type: "changed" }),
    post,
    markdown: safeMarkdown,
    json: jsonResponse,
  });
}

async function start(m: StartMessage): Promise<void> {
  try {
    checkServerImports(m.entry, m.folder);
    const module = (await import(m.entry)) as { default?: unknown };
    const main = module.default;
    const file = basename(m.entry);
    if (typeof main !== "function") throw new AppError(`${file} must export a default function: export default (coral) => ({ api(request, path, call) { … } })`);
    const made: unknown = await main(coralFor(m));
    noticeWrites();
    if (made !== undefined && made !== null && typeof made !== "object") throw new AppError(`${file}'s default function returned ${describe(made)}. Return { api(request, path, call) { … } }.`);
    app = (made ?? {}) as CoralApp;
    if (app.api !== undefined && typeof app.api !== "function") throw new AppError(`${file}: api must be a function, (request, path, call) => Response.`);
    if (app.close !== undefined && typeof app.close !== "function") throw new AppError(`${file}: close must be a function.`);
    send({ type: "ready" });
  } catch (error) {
    send({ type: "failed", message: messageOf(error), stack: error instanceof AppError ? undefined : stackOf(error) });
  }
}

// ---- Calls.

interface Open {
  abort: AbortController;
  reader?: ReadableStreamDefaultReader<unknown>;
}
const calls = new Map<number, Open>();
const encoder = new TextEncoder();

async function request(m: RequestMessage): Promise<void> {
  const call: Open = { abort: new AbortController() };
  calls.set(m.id, call);
  let response: Response;
  try {
    const body = m.body && m.method !== "GET" && m.method !== "HEAD" ? m.body : null;
    const req = new Request(m.url, { method: m.method, headers: m.headers, body, signal: call.abort.signal });
    const caller = Object.freeze({ ...m.caller });
    const serving = app;
    const answer: unknown = serving.api ? await current.run(caller, () => serving.api!(req, m.path, { caller, url: new URL(m.url) })) : null;
    noticeWrites();
    if (answer === null || answer === undefined) response = jsonResponse({ error: `Nothing at ${m.path}.` }, 404);
    else if (answer instanceof Response) response = answer;
    else throw new AppError(`api() answered ${m.method} ${m.path} with ${describe(answer)}. Return a Response, such as coral.json(value), or nothing for "not found".`);
  } catch (error) {
    calls.delete(m.id);
    noticeWrites();
    send({ type: "error", id: m.id, message: messageOf(error), stack: error instanceof AppError ? undefined : stackOf(error) });
    return;
  }
  if (!calls.has(m.id)) {
    // The caller left while the app was answering.
    response.body?.cancel().catch(() => {});
    return;
  }
  send({ type: "head", id: m.id, status: response.status, statusText: response.statusText, headers: [...response.headers], body: response.body !== null });
  if (response.body) call.reader = response.body.getReader();
  else calls.delete(m.id);
}

function bytesOf(value: unknown): Uint8Array<ArrayBuffer> {
  // Always a copy: the buffer moves to the host, and the app may still hold the one it gave.
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer);
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  return encoder.encode(typeof value === "string" ? value : String(value));
}

async function pull(id: number): Promise<void> {
  const call = calls.get(id);
  if (!call?.reader) {
    send({ type: "end", id });
    return;
  }
  try {
    for (;;) {
      const { done, value } = await call.reader.read();
      if (done) {
        calls.delete(id);
        noticeWrites();
        send({ type: "end", id });
        return;
      }
      const bytes = bytesOf(value);
      if (bytes.byteLength === 0) continue;
      send({ type: "chunk", id, bytes }, [bytes.buffer]);
      return;
    }
  } catch (error) {
    calls.delete(id);
    send({ type: "error", id, message: messageOf(error) });
  }
}

function abort(id: number): void {
  const call = calls.get(id);
  if (!call) return;
  calls.delete(id);
  call.abort.abort();
  call.reader?.cancel().catch(() => {});
}

async function stop(): Promise<void> {
  for (const id of [...calls.keys()]) abort(id);
  for (const waiting of asked.values()) waiting.reject(new AppError("The app is stopping."));
  asked.clear();
  try {
    await Promise.race([Promise.resolve(app.close?.()), new Promise((resolve) => setTimeout(resolve, 1500))]);
  } catch (error) {
    emit("error", `close() failed: ${stackOf(error) ?? messageOf(error)}`);
  }
  for (const db of stores.values()) {
    try {
      db.close();
    } catch {
      // closing is best effort; the thread ends next
    }
  }
  stores.clear();
  flushOutput();
  send({ type: "stopped" });
}

self.onmessage = (event: MessageEvent<ToWorker>) => {
  const m = event.data;
  switch (m.type) {
    case "start":
      void start(m);
      break;
    case "request":
      void request(m);
      break;
    case "pull":
      void pull(m.id);
      break;
    case "abort":
      abort(m.id);
      break;
    case "ping":
      send({ type: "pong", n: m.n });
      break;
    case "answer": {
      const waiting = asked.get(m.id);
      asked.delete(m.id);
      if (!waiting) break;
      if (m.ok) waiting.resolve(m.value);
      else waiting.reject(new AppError(m.message));
      break;
    }
    case "stop":
      void stop();
      break;
  }
};
