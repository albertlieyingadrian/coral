import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BadRecordError, DropUnavailableError, RecordGoneError, dropFolders, dropKey, pendingRecords, putRecord, safeRelativePath, sweepDrop, userTempFolder } from "../src/drop.ts";

const dirs: string[] = [];
function fresh(): string {
  const d = mkdtempSync(join(tmpdir(), "coral-drop-"));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ID = "0123456789abcdef";
const ID2 = "fedcba9876543210";
const bytes = (text: string) => new TextEncoder().encode(text);
const asUser = process.getuid?.() === 0 ? test.skip : test;

describe("a drop folder", () => {
  test("carries a record and its files from one program to another", () => {
    const folder = join(fresh(), "drop");
    const source = join(fresh(), "chart.svg");
    writeFileSync(source, "<svg/>");
    const path = putRecord([folder], ID, { kind: "note", text: "hello" }, [
      { path: "report.html", data: bytes("<h1>report</h1>") },
      { path: "img/chart.svg", from: source },
    ]);
    expect(path).toBe(join(folder, ID));
    expect(statSync(folder).mode & 0o777).toBe(0o700);

    const [pending, ...others] = pendingRecords([folder]);
    expect(others).toEqual([]);
    expect(pending!.id).toBe(ID);
    const { record, files } = pending!.read();
    expect(record).toEqual({ kind: "note", text: "hello" });
    expect(files.map((f) => [f.path, f.bytes])).toEqual([["report.html", 15], ["img/chart.svg", 6]]);
    expect(pending!.file(files[0]!, 1000).toString()).toBe("<h1>report</h1>");
    expect(pending!.file(files[1]!, 1000).toString()).toBe("<svg/>");

    pending!.remove();
    expect(pendingRecords([folder])).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test("shows a record only once it is complete", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 });
    mkdirSync(join(folder, `.tmp-${ID2}-1`)); // another program is still writing this one
    writeFileSync(join(folder, `.tmp-${ID2}-1`, "record.json"), "{");
    expect(pendingRecords([folder]).map((p) => p.id)).toEqual([ID]);
  });

  test("lists the oldest record first", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID2, { n: 1 });
    putRecord([folder], ID, { n: 2 });
    utimesSync(join(folder, ID2), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(pendingRecords([folder]).map((p) => p.id)).toEqual([ID2, ID]);
  });

  test("putting the same record twice leaves one", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 });
    putRecord([folder], ID, { n: 1 });
    expect(readdirSync(folder)).toEqual([ID]);
  });

  test("uses the first folder it can write and says so when there is none", () => {
    const base = fresh();
    const blocked = join(base, "a-file");
    writeFileSync(blocked, "not a folder");
    const second = join(base, "second");
    expect(putRecord([join(blocked, "drop"), second], ID, { n: 1 })).toBe(join(second, ID));
    expect(() => putRecord([join(blocked, "drop")], ID2, { n: 1 })).toThrow(DropUnavailableError);
    expect(() => putRecord([], ID2, { n: 1 })).toThrow(DropUnavailableError);
  });

  test("takes only ids it made the shape of", () => {
    const folder = join(fresh(), "drop");
    expect(() => putRecord([folder], "../escape", { n: 1 })).toThrow(/Not a record id/);
    expect(() => putRecord([folder], "ABCDEF0123456789", { n: 1 })).toThrow(/Not a record id/);
  });
});

describe("a drop folder is input from a program that is trusted less", () => {
  test("a folder other users can write to is not used", () => {
    const folder = join(fresh(), "drop");
    mkdirSync(folder, { mode: 0o700 });
    chmodSync(folder, 0o777);
    expect(() => putRecord([folder], ID, { n: 1 })).toThrow(DropUnavailableError);
    chmodSync(folder, 0o700);
    putRecord([folder], ID, { n: 1 });
    chmodSync(folder, 0o770);
    expect(pendingRecords([folder])).toEqual([]);
  });

  test("a folder that is a link is not used, and nothing is made through it", () => {
    const base = fresh();
    const real = join(base, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = join(base, "link");
    symlinkSync(real, link);
    expect(() => putRecord([link], ID, { n: 1 })).toThrow(DropUnavailableError);
    expect(() => putRecord([join(link, "inner")], ID, { n: 1 })).toThrow(DropUnavailableError);
    expect(readdirSync(real)).toEqual([]);
  });

  test("entries that are not records are passed over", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 });
    writeFileSync(join(folder, "aaaaaaaaaaaaaaaa"), "a file with a record's name");
    mkdirSync(join(folder, "not-an-id"));
    const elsewhere = join(fresh(), "elsewhere");
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, "record.json"), JSON.stringify({ record: { n: 2 }, files: [] }));
    symlinkSync(elsewhere, join(folder, "bbbbbbbbbbbbbbbb")); // a link named like a record
    expect(pendingRecords([folder]).map((p) => p.id)).toEqual([ID]);
  });

  test("a record that is not one is refused when read", () => {
    const folder = join(fresh(), "drop");
    const put = (id: string, content: string | null) => {
      mkdirSync(join(folder, id), { recursive: true });
      if (content !== null) writeFileSync(join(folder, id, "record.json"), content);
    };
    put("1111111111111111", "{ not json");
    put("2222222222222222", JSON.stringify({ files: [] }));
    put("3333333333333333", JSON.stringify({ record: { n: 1 }, files: [{ path: "../../etc/passwd", bytes: 1, sha256: "0".repeat(64) }] }));
    put("4444444444444444", JSON.stringify({ record: { n: 1 }, files: [{ path: "a.txt", bytes: -1, sha256: "0".repeat(64) }] }));
    put("5555555555555555", JSON.stringify({ record: "text", files: [] }));
    put("6666666666666666", "x".repeat(1_000_001));
    const outside = join(fresh(), "outside.json");
    writeFileSync(outside, JSON.stringify({ record: { stolen: true }, files: [] }));
    mkdirSync(join(folder, "7777777777777777"));
    symlinkSync(outside, join(folder, "7777777777777777", "record.json")); // would read a file outside the record
    const pending = pendingRecords([folder]);
    expect(pending.length).toBe(7);
    for (const p of pending) expect(() => p.read()).toThrow(BadRecordError);
  });

  test("a file that was changed, cut short, swapped for a link or is too large is refused", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 }, [
      { path: "a.txt", data: bytes("first") },
      { path: "b.txt", data: bytes("second") },
      { path: "c.txt", data: bytes("third") },
      { path: "d.txt", data: bytes("fourth") },
    ]);
    const [p] = pendingRecords([folder]);
    const { files } = p!.read();
    const at = (name: string) => join(folder, ID, "files", name);
    writeFileSync(at("a.txt"), "FIRST"); // same size, other bytes
    writeFileSync(at("b.txt"), "sec");
    const outside = join(fresh(), "outside.txt");
    writeFileSync(outside, "third");
    rmSync(at("c.txt"));
    symlinkSync(outside, at("c.txt"));
    expect(() => p!.file(files[0]!, 1000)).toThrow(/does not match/);
    expect(() => p!.file(files[1]!, 1000)).toThrow(/does not match/);
    expect(() => p!.file(files[2]!, 1000)).toThrow(BadRecordError);
    expect(() => p!.file(files[3]!, 3)).toThrow(/too large/);
    expect(p!.file(files[3]!, 1000).toString()).toBe("fourth");
    expect(readFileSync(outside, "utf8")).toBe("third");
  });

  test("a named pipe left where a file should be is refused at once", () => {
    // Opening a pipe to read waits for a writer. Nobody writes to these, so a reader that waited
    // would never come back, and neither would the program taking records in.
    const folder = join(fresh(), "drop");
    const pipe = (path: string) => expect(Bun.spawnSync(["mkfifo", path]).success).toBe(true);
    mkdirSync(join(folder, ID2), { recursive: true });
    pipe(join(folder, ID2, "record.json"));
    putRecord([folder], ID, { n: 1 }, [{ path: "a.txt", data: bytes("first") }]);
    rmSync(join(folder, ID, "files", "a.txt"));
    pipe(join(folder, ID, "files", "a.txt"));
    const pending = pendingRecords([folder]);
    const whole = pending.find((p) => p.id === ID)!;
    expect(() => pending.find((p) => p.id === ID2)!.read()).toThrow(BadRecordError);
    expect(() => whole.file(whole.read().files[0]!, 1000)).toThrow(BadRecordError);
  });

  test("a path inside a record cannot climb out or hide", () => {
    for (const ok of ["a.txt", "img/a.png", "a/b/c/d.txt", "name with spaces.md"]) expect(safeRelativePath(ok)).toBe(true);
    for (const bad of ["", "/etc/passwd", "../a", "a/../b", "a//b", "./a", ".hidden", "a/.git/config", "a\\b", "a\0b", "a/".repeat(9) + "a", "x".repeat(241), 7, null])
      expect(safeRelativePath(bad)).toBe(false);
    const folder = join(fresh(), "drop");
    expect(() => putRecord([folder], ID, { n: 1 }, [{ path: "../escape.txt", data: bytes("x") }])).toThrow(/Not a path/);
    expect(readdirSync(folder)).toEqual([]); // the half-made record was cleared away
  });

  test("a record taken by another program meanwhile is reported as gone, not as bad", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 });
    const [p] = pendingRecords([folder]);
    rmSync(join(folder, ID), { recursive: true });
    expect(() => p!.read()).toThrow(RecordGoneError);
  });
});

describe("sweeping", () => {
  test("removes what was never finished and what nobody took in, and leaves the rest", () => {
    const folder = join(fresh(), "drop");
    putRecord([folder], ID, { n: 1 });
    putRecord([folder], ID2, { n: 2 });
    mkdirSync(join(folder, ".tmp-aaaaaaaaaaaaaaaa-1"));
    mkdirSync(join(folder, ".tmp-bbbbbbbbbbbbbbbb-1"));
    mkdirSync(join(folder, "someone-elses-folder"));
    const hoursAgo = (h: number) => new Date(Date.now() - h * 36e5);
    utimesSync(join(folder, ID2), hoursAgo(8 * 24), hoursAgo(8 * 24));
    utimesSync(join(folder, ".tmp-bbbbbbbbbbbbbbbb-1"), hoursAgo(2), hoursAgo(2));
    expect(sweepDrop([folder])).toBe(2);
    expect(readdirSync(folder).sort()).toEqual([".tmp-aaaaaaaaaaaaaaaa-1", ID, "someone-elses-folder"].sort());
  });
});

describe("where records are dropped", () => {
  test("one store's records are kept apart from another's", () => {
    expect(dropKey("/a/store.sqlite")).toMatch(/^[0-9a-f]{12}$/);
    expect(dropKey("/a/store.sqlite")).toBe(dropKey("/a/store.sqlite"));
    expect(dropKey("/a/store.sqlite")).not.toBe(dropKey("/b/store.sqlite"));
    const folders = dropFolders("coral-test", "abc123");
    expect(folders.length).toBeGreaterThan(0);
    for (const f of folders) expect(f.endsWith(join("abc123"))).toBe(true);
    expect(new Set(folders).size).toBe(folders.length);
  });

  test("Claude Code's own temporary folder comes last, and a sandboxed session's record lands there", () => {
    const tmp = fresh();
    const id = process.getuid!();
    const shared = join(tmp, `coral-test-${id}`, "k1");
    const claude = join(tmp, `claude-${id}`, "coral-test", "k1");
    const folders = dropFolders("coral-test", "k1", tmp);
    expect(folders.slice(-2)).toEqual([shared, claude]);
    // In Claude Code's sandbox only its own temporary folder can be written. Here a file stands
    // where the shared folder's parent goes, and Claude Code has made its folder.
    writeFileSync(join(tmp, `coral-test-${id}`), "blocked");
    mkdirSync(join(tmp, `claude-${id}`), { mode: 0o700 });
    expect(putRecord([shared, claude], ID, { n: 1 })).toBe(join(claude, ID));
    expect(pendingRecords([shared, claude]).map((r) => r.id)).toEqual([ID]);
  });

  asUser("nothing makes Claude Code's folder, and one that someone else could change is not used", () => {
    const id = process.getuid!();
    const last = (tmp: string) => dropFolders("coral-test", "k1", tmp).at(-1)!;
    // Not there yet: Claude Code hasn't run, and nothing here makes its folder.
    const missing = fresh();
    expect(() => putRecord([last(missing)], ID, { n: 1 })).toThrow(DropUnavailableError);
    expect(existsSync(join(missing, `claude-${id}`))).toBe(false);
    // Writable by others without the sticky bit: anyone could swap what is made in it.
    const open = fresh();
    mkdirSync(join(open, `claude-${id}`), { mode: 0o700 });
    chmodSync(join(open, `claude-${id}`), 0o777);
    expect(() => putRecord([last(open)], ID, { n: 1 })).toThrow(DropUnavailableError);
    expect(readdirSync(join(open, `claude-${id}`))).toEqual([]);
    // A link, which anyone may leave in /tmp: nothing is made through it.
    const linked = fresh();
    const target = join(fresh(), "target");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, join(linked, `claude-${id}`));
    expect(() => putRecord([last(linked)], ID, { n: 1 })).toThrow(DropUnavailableError);
    expect(readdirSync(target)).toEqual([]);
    // With the sticky bit, as /tmp has, nobody may move another user's entries, so it is used.
    // Bun's chmodSync leaves the sticky bit out (1.3.14), so the system's chmod sets it.
    const sticky = fresh();
    mkdirSync(join(sticky, `claude-${id}`), { mode: 0o700 });
    expect(Bun.spawnSync(["chmod", "1777", join(sticky, `claude-${id}`)]).exitCode).toBe(0);
    expect(putRecord([last(sticky)], ID, { n: 1 })).toBe(join(last(sticky), ID));
  });

  asUser("the shared temporary folder is used, though on macOS /tmp is a link to /private/tmp", () => {
    const app = `coral-test-${process.pid}`;
    const parent = join("/tmp", `${app}-${process.getuid!()}`);
    try {
      const shared = join(parent, "k1");
      expect(dropFolders(app, "k1")).toContain(shared);
      expect(putRecord([shared], ID, { n: 1 })).toBe(join(shared, ID));
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  asUser("the user's own temporary folder is a real folder nobody else can write to", () => {
    const own = userTempFolder();
    if (own === null) return; // a system without one: /tmp is used
    const st = statSync(own);
    expect(st.isDirectory()).toBe(true);
    expect(st.uid).toBe(process.getuid!());
    expect(st.mode & 0o022).toBe(0);
  });
});
