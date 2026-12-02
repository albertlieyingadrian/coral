/**
 * An app's log: what its server printed and the problems it hit, from every program that ran it.
 * It is kept in the app's data folder, so `oh-sponge app logs` shows an agent what happened while
 * the person used the app, and it survives edits to the app's code.
 *
 * Two files of up to 256 KB each, so a chatty app keeps its last few thousand lines and no more.
 * Where the data folder can't be written, as in an agent's sandbox, nothing is kept.
 */
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { Level } from "./protocol.ts";

/** Where a problem came from: coral.json, the server, building the page, or the page as it ran. */
export type ProblemSource = "app" | "server" | "build" | "page";

export interface LogEntry {
  /** ISO time. */
  at: string;
  level: Level;
  text: string;
  /** Set for a problem; a line the server printed has none. */
  problem?: ProblemSource;
  /** A stack or a build's full output. */
  detail?: string;
  /** For a page's problem: which page. */
  page?: string;
  /** The program that wrote it: the app's host or a command. */
  via?: "page" | "command";
}

const FILE_BYTES = 256 * 1024;
const ENTRY_TEXT = 8_192;
const FLUSH_MS = 200;

export function logFolder(data: string): string {
  return join(data, ".coral");
}

export class AppLog {
  private pending: string[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private broken = false;
  private readonly file: string;

  constructor(
    private readonly data: string,
    private readonly via: "page" | "command",
  ) {
    this.file = join(logFolder(data), "log.jsonl");
  }

  add(entry: Omit<LogEntry, "at" | "via">): void {
    if (this.broken) return;
    const line: LogEntry = {
      at: new Date().toISOString(),
      ...entry,
      text: entry.text.length > ENTRY_TEXT ? `${entry.text.slice(0, ENTRY_TEXT)}…` : entry.text,
      ...(entry.detail ? { detail: entry.detail.slice(0, ENTRY_TEXT * 2) } : {}),
      via: this.via,
    };
    this.pending.push(JSON.stringify(line));
    if (this.pending.length >= 64) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), FLUSH_MS);
      this.timer.unref?.();
    }
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.pending.length || this.broken) return;
    const text = this.pending.join("\n") + "\n";
    this.pending = [];
    try {
      const folder = logFolder(this.data);
      if (!lstatSync(folder, { throwIfNoEntry: false })) mkdirSync(folder, { recursive: true, mode: 0o700 });
      const st = lstatSync(this.file, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) throw new Error("The log is a link.");
      if (st && st.size + text.length > FILE_BYTES) renameSync(this.file, join(folder, "log.1.jsonl"));
      appendFileSync(this.file, text, { mode: 0o600 });
      if (!st) chmodSync(this.file, 0o600);
    } catch {
      // A log that can't be written is not worth failing the app over.
      this.broken = true;
    }
  }
}

/** The newest entries of an app's log, oldest first. */
export function readLog(data: string, limit = 100): LogEntry[] {
  const folder = logFolder(data);
  const entries: LogEntry[] = [];
  for (const name of ["log.1.jsonl", "log.jsonl"]) {
    let text: string;
    try {
      const path = join(folder, name);
      if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) continue;
      text = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as LogEntry;
        if (typeof e.at === "string" && typeof e.text === "string") entries.push(e);
      } catch {
        // a torn line from a crash
      }
    }
  }
  return entries.slice(-Math.max(1, limit));
}
