/**
 * How long a session waits for `oh-sponge brief`. What always runs is the guard that matters in any
 * weather: the brief's one query over sightings reads only its own index. The timings run on a
 * store larger than a heavy user's (big-store.ts) only when asked, since a busy Mac or a slow test
 * machine would fail them for reasons of its own:
 *
 *   SPONGE_TIMING=1 bun test test/brief-speed.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { composeBrief, formatBrief, SENT_HERE_SQL } from "../src/post-commands.ts";
import { placeOf } from "../src/posts.ts";
import { LinksStore } from "../src/store.ts";
import { BIG_STORE_NOW as NOW, buildBigStore } from "./big-store.ts";
import { OWNER, tempDir } from "./fixture.ts";

const dir = realpathSync(tempDir("sponge-speed-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const path = join(dir, "store", "sponge.sqlite");

test("the brief's links come from their own index, never the table or every recent sighting", () => {
  const store = new LinksStore(join(dir, "plan.sqlite"), OWNER);
  try {
    const plan = (store.db.query(`EXPLAIN QUERY PLAN ${SENT_HERE_SQL}`).all(NOW.toISOString()) as { detail: string }[]).map((r) => r.detail);
    expect(plan[0]).toBe("SEARCH sightings USING COVERING INDEX sightings_people (at>?)");
  } finally {
    store.close();
  }
});

describe.if(!!process.env.SPONGE_TIMING)("timed on a large store", () => {
  let cwd = "";
  beforeAll(() => {
    const started = performance.now();
    cwd = buildBigStore(dir, path);
    console.log(`made a ${(statSync(path).size / 1e6).toFixed(0)} MB store in ${((performance.now() - started) / 1000).toFixed(1)} s`);
  }, 120_000);

  const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!;

  test("composing a brief takes well under 100 ms", () => {
    const store = new LinksStore(path, OWNER, { now: () => NOW, readOnly: true });
    try {
      const times: number[] = [];
      let text = "";
      for (let i = 0; i < 15; i++) {
        const t = performance.now();
        text = formatBrief(composeBrief(store, placeOf(cwd), NOW), NOW);
        times.push(performance.now() - t);
      }
      console.log(`brief, in the program: first ${times[0]!.toFixed(1)} ms, median ${median(times).toFixed(1)} ms`);
      expect(text).toStartWith("Sponge brief for acme/widgets: 60 notes, 200 notes for the whole Mac,");
      expect(text.split("\n").length).toBeLessThanOrEqual(40);
      expect(median(times)).toBeLessThan(100);
    } finally {
      store.close();
    }
  });

  test("the command as a session runs it", () => {
    for (const d of ["home", "transcripts"]) mkdirSync(join(dir, d), { recursive: true });
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), TMPDIR: process.env.TMPDIR ?? "/tmp",
      OH_SPONGE_DB: path, OH_SPONGE_CONFIG: join(dir, "config.json"), OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"), OH_SPONGE_DROP: join(dir, "drop"),
      CODEX_THREAD_ID: "thread-speed",
    };
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      const r = Bun.spawnSync({ cmd: [process.execPath, join(import.meta.dir, "..", "src", "cli.ts"), "brief"], env, cwd, stdout: "pipe", stderr: "pipe" });
      times.push(performance.now() - t);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.toString()).toStartWith("Sponge brief for acme/widgets:");
    }
    // Starting the program dominates; this only catches a brief that starts doing much more.
    console.log(`brief, the whole command: median ${median(times).toFixed(0)} ms`);
    expect(median(times)).toBeLessThan(2000);
  }, 60_000);
});
