/**
 * Call an app's server from a command, as `oh-sponge app call` does: the app runs in this program
 * for the one call, with its own store, whether or not OH has it open. Its open pages hear about
 * any write when this program lets go of the store.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { AppError, dataFolder, readApp, serverEntry, type Caller, type HostFunctions } from "./contract.ts";
import { AppLog } from "./log.ts";
import type { Level } from "./protocol.ts";
import { AppRunner, type ServerProblem } from "./runner.ts";
import { apiPath } from "./util.ts";

export interface CallInput {
  method: string;
  /** Under the app's `api/`: "items" and "/api/items" name the same thing. A query may follow. */
  path: string;
  headers?: HeadersInit;
  body?: BodyInit | null;
  caller: Caller;
}

export interface CallOptions {
  dataRoot: string;
  appsRoot?: string;
  worker?: string | URL;
  hangMs?: number;
  host?: HostFunctions;
  /** How long the whole call may take, in milliseconds: 60 seconds by default. */
  timeoutMs?: number;
  /** Keep what the server printed in the app's log. On by default. */
  log?: boolean;
  /** A line the server printed, or a call that failed, with its stack as `detail`. */
  onLog?(level: Level, text: string, detail?: string): void;
}

export interface CallResult {
  status: number;
  headers: Headers;
  body: Uint8Array;
  /** Why the server could not answer, when it could not. */
  problem?: ServerProblem;
}

const encoder = new TextEncoder();

function failure(status: number, problem: ServerProblem): CallResult {
  return { status, headers: new Headers({ "content-type": "application/json; charset=utf-8" }), body: encoder.encode(JSON.stringify({ error: problem.message })), problem };
}

export async function callApp(folderPath: string, input: CallInput, options: CallOptions): Promise<CallResult> {
  const folder = resolve(folderPath);
  const app = readApp(folder);
  const entry = serverEntry(folder);
  if (!entry) throw new AppError(`${app.id} has no server, so there is nothing to call. Its server would be server.ts.`);
  const data = dataFolder(folder, app.id, options.dataRoot, options.appsRoot);
  try {
    mkdirSync(data, { recursive: true, mode: 0o700 });
  } catch {
    // read-only here: the server opens its store to read
  }
  const log = options.log === false ? null : new AppLog(data, "command");
  const runner = new AppRunner({
    folder,
    entry: join(folder, entry),
    app,
    data,
    worker: options.worker,
    hangMs: options.hangMs,
    host: options.host,
    onLog: (level, text, detail) => {
      log?.add({ level, text, ...(detail ? { detail } : {}) });
      options.onLog?.(level, text, detail);
    },
    onProblem: (problem) => {
      if (problem) log?.add({ level: "error", text: problem.message, problem: "server", detail: problem.detail });
    },
  });
  const timeoutMs = options.timeoutMs ?? 60_000;
  try {
    const problem = await runner.start();
    if (problem) return failure(503, { message: `${app.name} could not start: ${problem.message}`, detail: problem.detail });
    const url = new URL(apiPath(input.path), "http://app.localhost");
    const method = input.method.toUpperCase();
    const body = input.body === undefined || input.body === null || method === "GET" || method === "HEAD" ? null : await new Response(input.body).arrayBuffer();
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await runner.call({ method, path: url.pathname, search: url.search, headers: new Headers(input.headers), body, caller: input.caller, signal });
    if (signal.aborted) return failure(504, { message: `${app.name} took over ${Math.round(timeoutMs / 1000)} seconds to answer.` });
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, body: bytes };
  } finally {
    await runner.stop();
    log?.flush();
  }
}
