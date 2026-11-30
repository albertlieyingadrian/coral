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
 */
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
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

function privateFolder(path: string): void {
  if (existsSync(path)) {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new Error(`Refusing a symlinked store folder: ${path}`);
    if (!st.isDirectory()) throw new Error(`Not a folder: ${path}`);
  } else mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

export interface OpenOptions {
  migrations: Migration[];
  /** Write a copy before migrating a store that has data. On by default. */
  snapshotBeforeMigrating?: boolean;
  readonly?: boolean;
}

export function openStore(path: string, options: OpenOptions): Database {
  if (path !== ":memory:") {
    privateFolder(dirname(path));
    if (existsSync(path) && lstatSync(path).isSymbolicLink()) throw new Error(`Refusing a symlinked store: ${path}`);
  }
  const db = new Database(path, options.readonly ? { readonly: true } : { create: true, readwrite: true, strict: true });
  if (path !== ":memory:") for (const suffix of ["", "-wal", "-shm"]) if (existsSync(path + suffix)) chmodSync(path + suffix, 0o600);
  db.exec("PRAGMA busy_timeout = 10000");
  if (!options.readonly) {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = FULL");
  }
  db.exec("PRAGMA foreign_keys = ON");
  const known = Math.max(0, ...options.migrations.map((m) => m.version));
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current > known) {
    db.close();
    throw new StoreTooNewError(current, known);
  }
  if (options.readonly || current === known) return db;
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
      db.close();
      throw error;
    }
  }
  return db;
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
