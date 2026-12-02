import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callApp, checkApp, dataFolder, type Caller, type HostContext } from "@hraness/coral/app";

const folder = join(import.meta.dir, "checklist");
const root = mkdtempSync(join(tmpdir(), "coral-checklist-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const person: Caller = { kind: "human", via: "page" };
const claude: Caller = { kind: "agent", via: "command", app: "claude-code", session: "33333333-3333-4333-8333-333333333333" };

// Sponge, as far as the app can tell: it records what was posted, and by whom.
const posts: { input: unknown; context: HostContext }[] = [];
const host = {
  post(input: unknown, context: HostContext) {
    posts.push({ input, context });
    return { id: `post-${posts.length}`, handedIn: false };
  },
};

let stores = 0;
/** A data folder of its own, so each test starts from an empty store. */
function freshData(): string {
  const dir = join(root, `data-${++stores}`);
  mkdirSync(dir);
  return dir;
}

async function call(dataRoot: string, caller: Caller, method: string, path: string, body?: unknown) {
  const result = await callApp(folder, { method, path, caller, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) }, { dataRoot, host, log: false });
  const text = new TextDecoder().decode(result.body);
  return { status: result.status, body: text ? JSON.parse(text) : null };
}

describe("the checklist example", () => {
  test("passes the runtime's check", async () => {
    const report = await checkApp(folder);
    expect(report.problems).toEqual([]);
    expect(report.app).toMatchObject({ id: "checklist", name: "Checklist", api: 1 });
    expect([report.page, report.server]).toEqual(["ui/main.tsx", "server.ts"]);
  });

  test("keeps steps, and who ticked each one", async () => {
    const data = freshData();
    expect(await call(data, claude, "POST", "steps", { steps: ["Write the migration", "Run it on a copy"] })).toEqual({ status: 201, body: { ids: [1, 2] } });
    expect(await call(data, person, "POST", "steps", { text: "Ship it" })).toEqual({ status: 201, body: { ids: [3] } });
    expect((await call(data, person, "POST", "steps", { text: "  " })).status).toBe(400);
    expect((await call(data, person, "POST", "steps", { steps: ["fine", 7] })).status).toBe(400);

    expect((await call(data, claude, "PATCH", "steps/1", { done: true })).status).toBe(200);
    expect((await call(data, person, "PATCH", "steps/2", { done: true })).status).toBe(200);
    expect((await call(data, person, "PATCH", "steps/2", { done: "yes" })).status).toBe(400);
    expect(await call(data, person, "PATCH", "steps/9", { done: true })).toEqual({ status: 404, body: { error: "There is no step 9." } });

    const steps = (await call(data, person, "GET", "steps")).body;
    expect(steps.map((s: { text: string; done: boolean; doneBy: string | null }) => [s.text, s.done, s.doneBy])).toEqual([
      ["Write the migration", true, "claude-code"],
      ["Run it on a copy", true, "you"],
      ["Ship it", false, null],
    ]);

    await call(data, person, "PATCH", "steps/2", { done: false });
    await call(data, person, "DELETE", "steps/3");
    expect((await call(data, person, "GET", "steps")).body).toMatchObject([
      { id: 1, done: true, doneBy: "claude-code" },
      { id: 2, done: false, doneBy: null, doneAt: null },
    ]);
    expect((await call(data, person, "GET", "nothing")).status).toBe(404);
  });

  test("shares the checklist in Sponge, credited to whoever asked", async () => {
    const data = freshData();
    expect(await call(data, claude, "POST", "share")).toEqual({ status: 400, body: { error: "There is nothing to share yet." } });
    await call(data, claude, "POST", "steps", { steps: ["Write the migration", "Run it on a copy"] });
    await call(data, claude, "PATCH", "steps/1", { done: true });

    expect(await call(data, claude, "POST", "share")).toEqual({ status: 200, body: { id: "post-1", handedIn: false } });
    expect(posts.at(-1)!.input).toEqual({
      title: "Checklist: 1 of 2 done",
      why: "The checklist as it stands.",
      markdown: "# Checklist\n\n- [x] Write the migration (claude-code)\n- [ ] Run it on a copy\n",
      name: "checklist",
    });
    expect(posts.at(-1)!.context.caller).toMatchObject({ kind: "agent", app: "claude-code" });

    await call(data, person, "POST", "share");
    expect(posts.at(-1)!.context.caller).toMatchObject({ kind: "human" });
  });

  test("passes on Sponge's refusal", async () => {
    const data = freshData();
    await call(data, person, "POST", "steps", { text: "Rotate the key" });
    const refusing = { post: () => Promise.reject(new Error("Too many posts in an hour.")) };
    const result = await callApp(folder, { method: "POST", path: "share", caller: person }, { dataRoot: data, host: refusing, log: false });
    expect([result.status, JSON.parse(new TextDecoder().decode(result.body))]).toEqual([422, { error: "Too many posts in an hour." }]);
  });

  test("upgrades a store made by the first version, and keeps its steps", async () => {
    const data = freshData();
    // The store as the app's first version left it: one table, at version 1.
    const where = dataFolder(folder, "checklist", data);
    mkdirSync(where, { recursive: true, mode: 0o700 });
    const old = new Database(join(where, "store.sqlite"));
    old.exec("CREATE TABLE steps (id INTEGER PRIMARY KEY, text TEXT NOT NULL, added_at TEXT NOT NULL, done_at TEXT)");
    old.query("INSERT INTO steps (text, added_at, done_at) VALUES (?, ?, ?)").run("Kept from before", "2026-11-30T09:00:00.000Z", "2026-11-30T10:00:00.000Z");
    old.exec("PRAGMA user_version = 1");
    old.close();

    expect((await call(data, person, "GET", "steps")).body).toEqual([{ id: 1, text: "Kept from before", done: true, doneAt: "2026-11-30T10:00:00.000Z", doneBy: null }]);
    // Before the second migration ran, the runtime kept a copy of the store as it was.
    expect(readdirSync(where).filter((f) => f.startsWith("store.sqlite.before-v2-"))).toHaveLength(1);
  });
});
