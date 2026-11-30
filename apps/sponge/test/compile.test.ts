import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { compile } from "../src/build.ts";
import { tempDir } from "./fixture.ts";

const dir = tempDir("sponge-compile-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("a compiled oh-sponge", () => {
  test("runs on its own and serves the page it carries", async () => {
    const { outfile, revision } = await compile(join(dir, "oh-sponge"), { revision: "test-rev" });
    expect(revision).toBe("test-rev");
    mkdirSync(join(dir, "home"));
    mkdirSync(join(dir, "transcripts"));
    // No Bun on PATH and no source next to it: only what the program carries.
    const env = { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"), OH_SPONGE_CONFIG: join(dir, "none.json"), OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts") };
    const version = Bun.spawnSync([outfile, "--version"], { env, cwd: dir });
    expect(version.stdout.toString()).toBe("oh-sponge 0.1.0 (test-rev)\n");

    const child = Bun.spawn([outfile, "serve", "--json"], { env, cwd: dir, stdin: "pipe", stdout: "pipe" });
    const reader = child.stdout.getReader();
    let line = "";
    while (!line.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) break;
      line += new TextDecoder().decode(value);
    }
    const { url } = JSON.parse(line);
    expect(await fetch(url).then((r) => r.text())).toContain("<title>Sponge</title>");
    expect((await fetch(`${url}app.js`)).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect((await fetch(`${url}nope.js`)).status).toBe(404);
    expect(await fetch(`${url}api/links?view=reading`).then((r) => r.json())).toMatchObject({ hits: [] });
    child.stdin.end();
    expect(await child.exited).toBe(0);
  }, 60_000);
});
