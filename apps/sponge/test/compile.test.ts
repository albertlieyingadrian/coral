import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./fixture.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const dir = tempDir("sponge-compile-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a compiled oh-sponge", () => {
  test("runs on its own and serves the page it carries", async () => {
    // The command OH's release runs, in a process of its own. Inside `bun test`, Bun 1.3.14's
    // Bun.build run from this folder can't resolve React from packages/coral, though the same
    // build works in its own process.
    const outfile = join(dir, "oh-sponge");
    const build = Bun.spawnSync([process.execPath, "apps/sponge/src/build.ts", "--compile", outfile, "--revision", "test-rev"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(`build.ts --compile failed:\n${build.stderr.toString()}`);
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "transcripts"));
    // No Bun on PATH and no source next to it: only what the program carries.
    const env = { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"), OH_SPONGE_CONFIG: join(dir, "none.json"), OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts") };
    const version = Bun.spawnSync([outfile, "--version"], { env, cwd: dir });
    expect(version.stdout.toString()).toBe("oh-sponge 0.1.0 (test-rev)\n");
    // The guide is the skill, carried inside the program for sessions that have no skill installed.
    const guide = Bun.spawnSync([outfile, "guide"], { env, cwd: dir });
    expect(guide.stdout.toString()).toStartWith("# oh-sponge\n");

    const child = Bun.spawn([outfile, "serve", "--json"], { env, cwd: dir, stdin: "pipe", stdout: "pipe" });
    const reader = child.stdout.getReader();
    let buffer = "";
    // One JSON value a line: the address first, then events.
    const nextLine = async (): Promise<Record<string, unknown>> => {
      while (!buffer.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("serve stopped");
        buffer += new TextDecoder().decode(value);
      }
      const end = buffer.indexOf("\n");
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      return JSON.parse(line);
    };
    const { url } = (await nextLine()) as { url: string };
    expect(await nextLine()).toMatchObject({ event: "attention", new: 0 });
    expect(await fetch(url).then((r) => r.text())).toContain("<title>Sponge</title>");
    expect((await fetch(`${url}app.js`)).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect((await fetch(`${url}nope.js`)).status).toBe(404);
    expect(await fetch(`${url}api/links?view=reading`).then((r) => r.json())).toMatchObject({ hits: [] });
    child.stdin.end();
    expect(await child.exited).toBe(0);
  }, 60_000);
});
