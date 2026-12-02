/**
 * The messages between an app's host and the worker thread that runs its server.
 *
 * The host sends `start` once, then requests. An answer comes back as `head`, then the host pulls
 * the body a piece at a time (`pull`, then `chunk` or `end`), so a slow reader holds the server
 * back instead of filling memory. `ping` must get a `pong` while calls are open: a server whose
 * thread is held answers no ping, and the host restarts it. The app asks its host for something,
 * such as a post to Sponge, with `host`, and the answer comes back as `answer`.
 */
import type { AppInfo, Caller } from "./contract.ts";

export type Level = "log" | "info" | "warn" | "error" | "debug";

export interface StartMessage {
  type: "start";
  /** The server file's absolute path. */
  entry: string;
  app: AppInfo;
  folder: string;
  data: string;
}

export interface RequestMessage {
  type: "request";
  id: number;
  method: string;
  /** The address the app sees: `http://<id>.localhost/api/…`, without the page's secret. */
  url: string;
  /** From the app's root, such as `/api/items`. */
  path: string;
  headers: [string, string][];
  /** Moved to the worker, not copied. */
  body: ArrayBuffer | null;
  caller: Caller;
}

export type ToWorker =
  | StartMessage
  | RequestMessage
  | { type: "pull"; id: number }
  | { type: "abort"; id: number }
  | { type: "ping"; n: number }
  | { type: "answer"; id: number; ok: true; value: unknown }
  | { type: "answer"; id: number; ok: false; message: string }
  | { type: "stop" };

export type FromWorker =
  | { type: "ready" }
  | { type: "failed"; message: string; stack?: string }
  | { type: "head"; id: number; status: number; statusText: string; headers: [string, string][]; body: boolean }
  | { type: "chunk"; id: number; bytes: Uint8Array<ArrayBuffer> }
  | { type: "end"; id: number }
  | { type: "error"; id: number; message: string; stack?: string }
  | { type: "log"; level: Level; text: string }
  | { type: "changed" }
  | { type: "host"; id: number; name: string; input: unknown; caller: Caller | null }
  | { type: "pong"; n: number }
  | { type: "stopped" };
