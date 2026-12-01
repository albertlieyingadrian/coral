/**
 * A local SQLite store that is hard to lose.
 *
 * - The folder is private to the user (0700) and the files are 0600. A symlinked folder or file
 *   is refused, so another program cannot redirect the store to somewhere it controls.
 * - WAL with `synchronous=FULL`: a committed write survives power loss.
 * - Migrations are numbered and run once each, in one transaction. Before the first migration
 *   on a store that already holds data, a copy is written next to it with `VACUUM INTO`.
 * - A store written by a newer version is refused rather than opened, so an older build cannot
 *   misread or downgrade it.
 * - A program that may not write here, such as an agent in a sandbox, can still read.
 *   `openStoreToRead` makes no folder, sets no permission and runs no upgrade.
 */
import { Database, constants } from "bun:sqlite";
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

export interface Migration {
  /** 1, 2, 3, … in order. Never renumber or edit one that has shipped. */
  version: number;
  up: (db: Database) => void;
}

export class StoreTooNewError extends Error {
  constructor(readonly found: number, readonly known: number) {
    super(`This store was written by a newer version (schema ${found}; this build knows ${known}). Update before opening it.`);
  }
}

/** `openStoreToRead` found no store at the path. */
export class StoreMissingError extends Error {
  constructor(readonly path: string) {
    super(`No store at ${path}.`);
  }
}

/**
 * Set a mode only where it differs. Setting a mode that is already set still counts as a write,
 * and a sandbox that lets a program read the store refuses it.
 */
function ensureMode(path: string, mode: number): void {
  if ((lstatSync(path).mode & 0o777) !== mode) chmodSync(path, mode);
}

function refuseSymlinks(path: string): void {
  const folder = dirname(path);
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error(`Refusing a symlinked store folder: ${folder}`);
  if (st && !st.isDirectory()) throw new Error(`Not a folder: ${folder}`);
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing a symlinked store: ${path}`);
}

function privateFolder(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  ensureMode(path, 0o700);
}

export interface OpenOptions {
  migrations: Migration[];
  /** Write a copy before migrating a store that has data. On by default. */
  snapshotBeforeMigrating?: boolean;
}

/** The schema a store is at and the newest one this build knows; refuses a store from a newer build. */
function schema(db: Database, migrations: Migration[]): { current: number; known: number } {
  const known = Math.max(0, ...migrations.map((m) => m.version));
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current > known) throw new StoreTooNewError(current, known);
  return { current, known };
}

/** Open a store to read and write, creating it or upgrading it first when needed. */
export function openStore(path: string, options: OpenOptions): Database {
  if (path !== ":memory:") {
    refuseSymlinks(path);
    privateFolder(dirname(path));
  }
  const db = new Database(path, { create: true, readwrite: true, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000");
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
    if (path !== ":memory:") {
      // Leave the write-ahead log's two files in place when the last writer closes. A reader that
      // may not write in this folder (openStoreToRead) can use them and cannot create them.
      // Apple's SQLite does this already; Bun's own, on Linux, removes them unless asked.
      db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
      for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) ensureMode(path + suffix, 0o600);
    }
    db.exec("PRAGMA foreign_keys = ON");
    const { current, known } = schema(db, options.migrations);
    if (current === known) return db;
    const pending = options.migrations.filter((m) => m.version > current).sort((a, b) => a.version - b.version);
    const hasData = current > 0;
    if (hasData && options.snapshotBeforeMigrating !== false && path !== ":memory:") {
      const copy = `${path}.before-v${pending[0]!.version}-${Date.now()}`;
      db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
      chmodSync(copy, 0o600);
    }
    for (const m of pending) {
      db.exec("BEGIN IMMEDIATE");
      try {
        m.up(db);
        db.exec(`PRAGMA user_version = ${m.version}`);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export interface ReadStore {
  db: Database;
  /**
   * The schema the store is at. It can be lower than the newest migration: a store nobody has
   * upgraded yet is read as it is, so the caller must not expect newer tables in it.
   */
  version: number;
  /**
   * The store was read as a fixed file, without its write-ahead log, because the log's files are
   * missing and this program may not create them. Everything committed before the last writer
   * closed is there. Bind parameters by position on this connection, or with their `$` prefix:
   * it is not opened in Bun's strict mode.
   */
  fixed: boolean;
}

/**
 * Open a store to read, changing nothing on disk. For a program that may read the store's folder
 * and not write in it: no folder is made, no permission is set and no upgrade runs.
 */
export function openStoreToRead(path: string, options: { migrations: Migration[] }): ReadStore {
  refuseSymlinks(path);
  if (!existsSync(path)) throw new StoreMissingError(path);
  const open = (name: string, flags?: number): { db: Database; current: number } => {
    const db = flags === undefined ? new Database(name, { readonly: true, strict: true }) : new Database(name, flags);
    try {
      db.exec("PRAGMA busy_timeout = 10000");
      db.exec("PRAGMA foreign_keys = ON");
      // The first statement that touches the file: a store that cannot be read fails here.
      return { db, current: schema(db, options.migrations).current };
    } catch (error) {
      db.close();
      throw error;
    }
  };
  try {
    const { db, current } = open(path);
    return { db, version: current, fixed: false };
  } catch (error) {
    // A WAL store needs its -shm file even to read. When the log's files are missing and cannot
    // be created here, SQLite says it cannot open the store. Nothing is waiting in a log that
    // does not exist, so the main file alone is the whole store.
    if (error instanceof StoreTooNewError || !isAccessError(error) || (statSync(`${path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) throw error;
    // The address form needs SQLITE_OPEN_URI: Apple's SQLite reads `file:` names without it and
    // Bun's own, on Linux, takes one for a file's literal name. Bun accepts flags or its options,
    // not both, so this connection binds parameters the default way, not the strict one.
    const { db, current } = open(`file:${path.replace(/[%?#]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    return { db, version: current, fixed: true };
  }
}

/**
 * Whether this program may write the store, or create it where there is none yet. A sandbox
 * answers no here even though the files' own permissions would allow it.
 */
export function storeIsWritable(path: string): boolean {
  let at = dirname(path);
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  try {
    accessSync(at, fsConstants.W_OK);
    if (existsSync(path)) accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when an error means this program may not write here, whether the system or SQLite said so. */
export function isAccessError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string") return false;
  return code === "EPERM" || code === "EACCES" || code === "EROFS" || code === "SQLITE_CANTOPEN" || code.startsWith("SQLITE_READONLY");
}

/** Run `fn` in one write transaction that takes the write lock up front. */
export function write<T>(db: Database, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
