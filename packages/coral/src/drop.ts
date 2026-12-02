/**
 * A drop folder: where a program that may not write a store leaves a record for one that may.
 *
 * An agent's sandbox usually lets it read everywhere and write only in its working folder and
 * the temporary folders; Claude Code's lets it write only its own temporary folder. So a
 * sandboxed program writes each record as one small folder in a temporary folder, and the next
 * program that can write the store takes the records in.
 *
 * - A record appears all at once. It is written under a name that readers skip and renamed into
 *   place when complete. Each file's size and SHA-256 are in the record, so a file that was cut
 *   short or swapped is noticed.
 * - A record's name is its id. Whoever takes records in applies each id once, so taking the same
 *   record twice, or two programs taking it at the same moment, changes nothing.
 * - The folder is input from a less trusted program. Readers accept only real folders and files
 *   (never a symbolic link) owned by this user, bound every size, and check every path.
 *
 * This module finds the folders and moves records through them. What a record means, and whether
 * it is acceptable, is for the app that owns the store.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Sixteen hex characters, made where the record was written. */
export const RECORD_ID = /^[0-9a-f]{16}$/;

const RECORD_FILE = "record.json";
const FILES = "files";
/** The record itself, without its files. */
const MAX_RECORD_BYTES = 1_000_000;
/** A record still being written after this long was abandoned. */
const ABANDONED_MS = 36e5;
/** A record nobody could take in for this long is removed. */
const EXPIRED_MS = 7 * 864e5;

export class DropUnavailableError extends Error {
  constructor() {
    super("No temporary folder this program can write to.");
  }
}

/** A record that cannot be accepted. The message says why and never quotes the record. */
export class BadRecordError extends Error {}

/** The record was taken away while it was being read: another program took it in first. */
export class RecordGoneError extends Error {
  constructor() {
    super("The record is no longer there.");
  }
}

function code(error: unknown): string | undefined {
  const c = (error as { code?: unknown } | null)?.code;
  return typeof c === "string" ? c : undefined;
}

export interface RecordFile {
  /** Where the file sits inside the record, such as `report.html` or `img/a.png`. */
  path: string;
  bytes: number;
  sha256: string;
}

export type PutFile = { path: string; from: string } | { path: string; data: Uint8Array };

function uid(): number | undefined {
  return process.getuid?.();
}

/** A real folder that only this user can write to. */
function ownFolder(path: string): boolean {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return !!st && st.isDirectory() && !st.isSymbolicLink() && st.uid === uid() && (st.mode & 0o022) === 0;
}

/**
 * Whether a drop folder's parent may be made inside `path`: a folder whose entries nobody else
 * can move or replace. That is a folder of this user's or root's that neither group nor others
 * may write, or one with the sticky bit, such as /tmp, where nobody may move or remove another
 * user's entries. A link counts only when root made it, as macOS makes /tmp a link to
 * /private/tmp; anyone may make a link in /tmp.
 */
function guarded(path: string): boolean {
  let st = lstatSync(path, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) st = st.uid === 0 ? statSync(path, { throwIfNoEntry: false }) : undefined;
  if (!st?.isDirectory() || (st.uid !== uid() && st.uid !== 0)) return false;
  return (st.mode & 0o022) === 0 || (st.mode & 0o1000) !== 0;
}

let temp: string | null | undefined;

/**
 * The temporary folder the system keeps for this user alone. On macOS it is the one
 * `getconf DARWIN_USER_TEMP_DIR` names, whatever TMPDIR says, so every program one person runs
 * agrees on it.
 */
export function userTempFolder(env: Record<string, string | undefined> = process.env): string | null {
  if (temp !== undefined) return temp;
  const accept = (path: string | undefined): string | null => {
    if (!path?.startsWith("/")) return null;
    try {
      const real = realpathSync(path);
      return ownFolder(real) ? real : null;
    } catch {
      return null;
    }
  };
  if (process.platform === "darwin") {
    // TMPDIR usually names it already, which saves starting a program to ask.
    const named = env.TMPDIR && /^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/T\/?$/.test(env.TMPDIR) ? accept(env.TMPDIR) : null;
    if (named) return (temp = named);
    try {
      const asked = Bun.spawnSync(["/usr/bin/getconf", "DARWIN_USER_TEMP_DIR"], { stdout: "pipe", stderr: "ignore" });
      return (temp = asked.success ? accept(asked.stdout.toString().trim()) : null);
    } catch {
      return (temp = null);
    }
  }
  return (temp = accept(env.XDG_RUNTIME_DIR));
}

/**
 * Where records for one store are dropped, best first:
 *
 * 1. the user's own temporary folder;
 * 2. `/tmp`, which most sandboxes also leave writable;
 * 3. Claude Code's own temporary folder, `/tmp/claude-<uid>`. Claude Code's sandbox lets a
 *    session write only its working folder and that folder, which is TMPDIR inside the sandbox,
 *    so a sandboxed Claude Code session can write nothing else here. Records go inside the folder
 *    Claude Code made: nothing here makes `/tmp/claude-<uid>` itself, and one that another user
 *    made, or made as a link, is not used (`guarded`). It is listed even before it exists, so a
 *    program that takes records in finds it once Claude Code makes it.
 *
 * `key` keeps one store's records apart from another's, so a test store never takes in what was
 * meant for the real one. `tmp` is where the shared temporary folders are; tests name another.
 */
export function dropFolders(app: string, key: string, tmp = "/tmp"): string[] {
  const out: string[] = [];
  const own = userTempFolder();
  if (own) out.push(join(own, app, key));
  const id = uid();
  if (id !== undefined) out.push(join(tmp, `${app}-${id}`, key), join(tmp, `claude-${id}`, app, key));
  return out;
}

/** A stable short key for a store's path. */
export function dropKey(storePath: string): string {
  return createHash("sha256").update(storePath).digest("hex").slice(0, 12);
}

function makeFolder(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if (code(error) !== "EEXIST") throw error; // another program made it at the same moment
  }
}

/**
 * Whether a drop folder can be used: a real folder that only this user can write to. With
 * `create`, a missing one is made first, and only inside a parent that passes the same test, so
 * nothing is ever made through a link someone else left in a shared folder. A missing parent is
 * made only inside a folder nobody else can change (`guarded`), and never along with the
 * folders above it.
 */
function usable(folder: string, create: boolean): boolean {
  try {
    if (create && !existsSync(folder)) {
      const parent = dirname(folder);
      if (!existsSync(parent)) {
        if (!guarded(dirname(parent))) return false;
        makeFolder(parent);
      }
      if (!ownFolder(parent)) return false;
      makeFolder(folder);
    }
    return ownFolder(folder);
  } catch {
    return false;
  }
}

/**
 * The drop folders that can be used now, making any that are missing the way `putRecord` would.
 * A program that takes records in watches these, so a record is noticed as it arrives.
 */
export function usableDropFolders(folders: string[]): string[] {
  return folders.filter((folder) => usable(folder, true));
}

/** A path inside a record: plain names joined by `/`, nothing that climbs out or hides. */
export function safeRelativePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || path.length > 240 || path.includes("\\") || path.includes("\0")) return false;
  const parts = path.split("/");
  return parts.length <= 8 && parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.startsWith("."));
}

/**
 * Read a regular file without following a symbolic link, refusing one larger than `max`.
 * O_NONBLOCK is for a named pipe left where a file should be: opening one would otherwise wait
 * for a writer that never comes, and whoever takes records in would wait with it.
 */
function readRegular(path: string, max: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new BadRecordError("not a regular file");
    if (st.size > max) throw new BadRecordError("too large");
    const out = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, out, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return read === st.size ? out : out.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/**
 * Write one record, with any files, into the first drop folder this program can write to.
 * Returns the record's folder. Throws DropUnavailableError when none can be written.
 */
export function putRecord(folders: string[], id: string, record: object, files: PutFile[] = []): string {
  if (!RECORD_ID.test(id)) throw new Error(`Not a record id: ${id}`);
  for (const folder of folders) {
    if (!usable(folder, true)) continue;
    const building = join(folder, `.tmp-${id}-${process.pid}`);
    try {
      mkdirSync(building, { mode: 0o700 });
    } catch {
      continue; // this folder cannot be written; try the next
    }
    try {
      const listed: RecordFile[] = [];
      for (const f of files) {
        if (!safeRelativePath(f.path)) throw new Error(`Not a path a record can hold: ${f.path}`);
        const data = "data" in f ? f.data : readFileSync(f.from);
        const target = join(building, FILES, f.path);
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        writeFileSync(target, data, { mode: 0o600 });
        listed.push({ path: f.path, bytes: data.byteLength, sha256: createHash("sha256").update(data).digest("hex") });
      }
      writeFileSync(join(building, RECORD_FILE), JSON.stringify({ record, files: listed }), { mode: 0o600 });
      const path = join(folder, id);
      try {
        renameSync(building, path);
      } catch (error) {
        // The same record was put before and still waits: putting it again changes nothing.
        if (code(error) !== "ENOTEMPTY" && code(error) !== "EEXIST") throw error;
        rmSync(building, { recursive: true, force: true });
      }
      return path;
    } catch (error) {
      rmSync(building, { recursive: true, force: true });
      throw error;
    }
  }
  throw new DropUnavailableError();
}

export interface PendingRecord {
  id: string;
  /** The record's folder. */
  path: string;
  /** When it was dropped. */
  mtimeMs: number;
  /** Parse the record. Throws BadRecordError when it is not one, RecordGoneError when it was taken away meanwhile. */
  read(): { record: unknown; files: RecordFile[] };
  /** One file's bytes, checked against the size and hash the record gave. Throws BadRecordError when they differ. */
  file(file: RecordFile, maxBytes: number): Buffer;
  remove(): void;
}

/** Every complete record waiting in the folders, oldest first. */
export function pendingRecords(folders: string[]): PendingRecord[] {
  const out: PendingRecord[] = [];
  for (const folder of folders) {
    if (!usable(folder, false)) continue;
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const id of names) {
      if (!RECORD_ID.test(id)) continue;
      const path = join(folder, id);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st || !st.isDirectory() || st.uid !== uid()) continue;
      out.push({
        id,
        path,
        mtimeMs: st.mtimeMs,
        read() {
          let parsed: unknown;
          try {
            parsed = JSON.parse(readRegular(join(path, RECORD_FILE), MAX_RECORD_BYTES).toString("utf8"));
          } catch (error) {
            if (code(error) === "ENOENT") throw new RecordGoneError();
            throw error instanceof BadRecordError ? error : new BadRecordError("unreadable");
          }
          const value = parsed as { record?: unknown; files?: unknown } | null;
          if (!value || typeof value !== "object" || !value.record || typeof value.record !== "object") throw new BadRecordError("not a record");
          const files = Array.isArray(value.files) ? value.files : [];
          for (const f of files as Partial<RecordFile>[])
            if (!f || !safeRelativePath(f.path) || !Number.isSafeInteger(f.bytes) || f.bytes! < 0 || typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256))
              throw new BadRecordError("bad file list");
          return { record: value.record, files: files as RecordFile[] };
        },
        file(file, maxBytes) {
          if (!safeRelativePath(file.path)) throw new BadRecordError("bad file path");
          if (file.bytes > maxBytes) throw new BadRecordError("file too large");
          let data: Buffer;
          try {
            data = readRegular(join(path, FILES, file.path), maxBytes);
          } catch (error) {
            if (code(error) === "ENOENT" && !existsSync(path)) throw new RecordGoneError();
            throw error instanceof BadRecordError ? error : new BadRecordError("file unreadable");
          }
          if (data.byteLength !== file.bytes || createHash("sha256").update(data).digest("hex") !== file.sha256) throw new BadRecordError("file does not match the record");
          return data;
        },
        remove() {
          rmSync(path, { recursive: true, force: true });
        },
      });
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.id < b.id ? -1 : 1));
}

/** Remove records that were never finished and records nobody could take in. Returns how many. */
export function sweepDrop(folders: string[], now = Date.now()): number {
  let removed = 0;
  for (const folder of folders) {
    if (!usable(folder, false)) continue;
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      const building = name.startsWith(".tmp-");
      if (!building && !RECORD_ID.test(name)) continue;
      const path = join(folder, name);
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st || !st.isDirectory() || st.uid !== uid()) continue;
      if (now - st.mtimeMs < (building ? ABANDONED_MS : EXPIRED_MS)) continue;
      rmSync(path, { recursive: true, force: true });
      removed++;
    }
  }
  return removed;
}
