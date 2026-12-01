import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreMissingError, StoreTooNewError, isAccessError, openStore, openStoreToRead, storeIsWritable, write, type Migration } from "../src/sqlite.ts";

const MIGRATIONS: Migration[] = [
  { version: 1, up: (db) => db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)") },
  { version: 2, up: (db) => db.exec("ALTER TABLE notes ADD COLUMN at TEXT") },
];

const dirs: string[] = [];
function fresh(): string {
  const d = mkdtempSync(join(tmpdir(), "coral-sqlite-"));
  dirs.push(d);
  return d;
}
/** Make a folder and everything in it writable again, so it can be removed. */
function unlock(dir: string): void {
  chmodSync(dir, 0o700);
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) unlock(p);
    else if (st.isFile()) chmodSync(p, 0o600);
  }
}
afterAll(() => {
  for (const d of dirs) {
    unlock(d);
    rmSync(d, { recursive: true, force: true });
  }
});

/** A store with two rows, closed. */
function made(): { dir: string; path: string } {
  const dir = join(fresh(), "store");
  const path = join(dir, "data.sqlite");
  const db = openStore(path, { migrations: MIGRATIONS });
  write(db, () => {
    db.query("INSERT INTO notes (text) VALUES (?)").run("one");
    db.query("INSERT INTO notes (text) VALUES (?)").run("two");
  });
  db.close();
  return { dir, path };
}

/** Take away this user's permission to write the folder and its files, as a sandbox would. */
function lock(dir: string): void {
  for (const name of readdirSync(dir)) chmodSync(join(dir, name), 0o400);
  chmodSync(dir, 0o500);
}

const count = (db: Database) => (db.query("SELECT count(*) AS n FROM notes").get() as { n: number }).n;
/** Permission bits mean nothing to root, so the tests that rely on them are skipped for it. */
const asUser = process.getuid?.() === 0 ? test.skip : test;

describe("a store opened to write", () => {
  test("is private to the user", () => {
    const { dir, path } = made();
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("keeps its log files when the last writer closes, so a reader that may not create them can read", () => {
    const { path } = made();
    expect(existsSync(`${path}-wal`)).toBe(true);
    expect(existsSync(`${path}-shm`)).toBe(true);
  });

  test("opens again without changing permissions that are already right", () => {
    const { dir, path } = made();
    const before = statSync(dir).ctimeMs;
    openStore(path, { migrations: MIGRATIONS }).close();
    // A chmod, even to the same mode, moves the change time.
    expect(statSync(dir).ctimeMs).toBe(before);
  });

  test("refuses a store behind a symlink", () => {
    const { dir } = made();
    const link = join(fresh(), "link");
    symlinkSync(dir, link);
    expect(() => openStore(join(link, "data.sqlite"), { migrations: MIGRATIONS })).toThrow(/symlinked/);
    expect(() => openStoreToRead(join(link, "data.sqlite"), { migrations: MIGRATIONS })).toThrow(/symlinked/);
  });
});

describe("a store opened to read", () => {
  asUser("is read where this user may not write, and nothing on disk changes", () => {
    const { dir, path } = made();
    lock(dir);
    const before = readdirSync(dir).sort();
    expect(storeIsWritable(path)).toBe(false);
    const opened = openStoreToRead(path, { migrations: MIGRATIONS });
    expect(opened.version).toBe(2);
    expect(opened.fixed).toBe(false);
    expect(count(opened.db)).toBe(2);
    expect(() => opened.db.exec("INSERT INTO notes (text) VALUES ('three')")).toThrow();
    opened.db.close();
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(statSync(dir).mode & 0o777).toBe(0o500);
  });

  asUser("is read as a fixed file when its log files are gone and cannot be made", () => {
    const { dir, path } = made();
    rmSync(`${path}-wal`);
    rmSync(`${path}-shm`);
    lock(dir);
    const opened = openStoreToRead(path, { migrations: MIGRATIONS });
    expect(opened.fixed).toBe(true);
    expect(count(opened.db)).toBe(2);
    opened.db.close();
    expect(readdirSync(dir)).toEqual(["data.sqlite"]);
  });

  test("sees what a writer commits while it is open", () => {
    const { path } = made();
    const reader = openStoreToRead(path, { migrations: MIGRATIONS });
    const writer = openStore(path, { migrations: MIGRATIONS });
    writer.query("INSERT INTO notes (text) VALUES (?)").run("three");
    expect(count(reader.db)).toBe(3);
    writer.close();
    reader.db.close();
  });

  test("says so when there is no store, and makes none", () => {
    const dir = join(fresh(), "nothing-here");
    expect(() => openStoreToRead(join(dir, "data.sqlite"), { migrations: MIGRATIONS })).toThrow(StoreMissingError);
    expect(existsSync(dir)).toBe(false);
  });

  test("does not upgrade an older store, and reports the schema it is at", () => {
    const dir = join(fresh(), "store");
    const path = join(dir, "data.sqlite");
    const old = openStore(path, { migrations: MIGRATIONS.slice(0, 1) });
    old.query("INSERT INTO notes (text) VALUES (?)").run("one");
    old.close();
    const opened = openStoreToRead(path, { migrations: MIGRATIONS });
    expect(opened.version).toBe(1);
    expect(count(opened.db)).toBe(1);
    opened.db.close();
    expect(readdirSync(dir).filter((n) => n.includes("before-v"))).toEqual([]);
    const again = new Database(path, { readonly: true });
    expect((again.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
    again.close();
  });

  test("refuses a store from a newer build", () => {
    const { path } = made();
    expect(() => openStoreToRead(path, { migrations: MIGRATIONS.slice(0, 1) })).toThrow(StoreTooNewError);
    expect(() => openStore(path, { migrations: MIGRATIONS.slice(0, 1) })).toThrow(StoreTooNewError);
  });
});

describe("whether a store may be written", () => {
  test("yes where the folder can be made or written", () => {
    const dir = fresh();
    expect(storeIsWritable(join(dir, "not", "made", "yet", "data.sqlite"))).toBe(true);
    const { path } = made();
    expect(storeIsWritable(path)).toBe(true);
  });

  asUser("no where the folder or the file is read-only", () => {
    const { dir, path } = made();
    chmodSync(path, 0o400);
    expect(storeIsWritable(path)).toBe(false);
    chmodSync(path, 0o600);
    const empty = join(fresh(), "empty");
    mkdirSync(empty);
    chmodSync(empty, 0o500);
    expect(storeIsWritable(join(empty, "data.sqlite"))).toBe(false);
    lock(dir);
    expect(storeIsWritable(path)).toBe(false);
  });

  test("an access error is told apart from other failures", () => {
    expect(isAccessError(Object.assign(new Error("x"), { code: "EPERM" }))).toBe(true);
    expect(isAccessError(Object.assign(new Error("x"), { code: "SQLITE_READONLY_DIRECTORY" }))).toBe(true);
    expect(isAccessError(Object.assign(new Error("x"), { code: "SQLITE_CANTOPEN" }))).toBe(true);
    expect(isAccessError(Object.assign(new Error("x"), { code: "SQLITE_BUSY" }))).toBe(false);
    expect(isAccessError(new Error("x"))).toBe(false);
    expect(isAccessError(null)).toBe(false);
  });
});
