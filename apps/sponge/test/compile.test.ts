import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./fixture.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const dir = tempDir("sponge-compile-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const outfile = join(dir, "oh-sponge");
// No Bun on PATH and no source next to it: only what the program carries. Its own drop folder, so
// `serve` makes none in this Mac's temporary folders, Claude Code's included.
const env = { PATH: "/usr/bin:/bin", HOME: join(dir, "home"), OH_SPONGE_DB: join(dir, "store", "sponge.sqlite"), OH_SPONGE_CONFIG: join(dir, "none.json"), OH_SPONGE_TRANSCRIPTS: join(dir, "transcripts"), OH_SPONGE_DROP: join(dir, "drop") };
let built = false;

/** The command OH's release runs, once, in a process of its own. Inside `bun test`, Bun 1.3.14's Bun.build run from this folder can't resolve React from packages/coral, though the same build works in its own process. */
function compile(): void {
  if (built) return;
  const build = Bun.spawnSync([process.execPath, "apps/sponge/src/build.ts", "--compile", outfile, "--revision", "test-rev"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (build.exitCode !== 0) throw new Error(`build.ts --compile failed:\n${build.stderr.toString()}`);
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "transcripts"));
  built = true;
}

/** Read a child's standard output one JSON line at a time. */
function lines(stream: ReadableStream<Uint8Array>): () => Promise<Record<string, unknown>> {
  const reader = stream.getReader();
  let buffer = "";
  return async () => {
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
}

describe("a compiled oh-sponge", () => {
  test("runs on its own and serves the page it carries", async () => {
    compile();
    const version = Bun.spawnSync([outfile, "--version"], { env, cwd: dir });
    expect(version.stdout.toString()).toBe("oh-sponge 0.1.0 (test-rev)\n");
    // The guide is the skill, carried inside the program for sessions that have no skill installed.
    const guide = Bun.spawnSync([outfile, "guide"], { env, cwd: dir });
    expect(guide.stdout.toString()).toStartWith("# oh-sponge\n");

    const child = Bun.spawn([outfile, "serve", "--json"], { env, cwd: dir, stdin: "pipe", stdout: "pipe" });
    // One JSON value a line: the address first, then events.
    const nextLine = lines(child.stdout);
    const { url } = (await nextLine()) as { url: string };
    expect(await nextLine()).toMatchObject({ event: "attention", new: 0 });
    const html = await fetch(url).then((r) => r.text());
    expect(html).toContain("<title>Sponge</title>");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
    const css = await fetch(new URL("app.css", url)).then((r) => r.text());
    expect(css.replace(/\s/g, "")).toContain("@media(prefers-color-scheme:light)");
    expect((await fetch(`${url}app.js`)).headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect((await fetch(`${url}nope.js`)).status).toBe(404);
    expect(await fetch(`${url}api/links?view=reading`).then((r) => r.json())).toMatchObject({ hits: [] });
    child.stdin.end();
    expect(await child.exited).toBe(0);
  }, 60_000);

  test("makes, checks, calls and serves an app on its own, and asks npm for nothing", async () => {
    compile();
    // A stand-in for npm's registry, to see that nothing asks it for a package.
    const asked: string[] = [];
    const registry = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        asked.push(new URL(request.url).pathname);
        return new Response("{}", { status: 404 });
      },
    });
    const npm = `http://127.0.0.1:${registry.port}/`;
    const appEnv = { ...env, OH_APPS: join(dir, "apps"), OH_APPS_DATA: join(dir, "apps-data"), BUN_CONFIG_REGISTRY: npm, NPM_CONFIG_REGISTRY: npm, npm_config_registry: npm };
    // Not spawnSync: the stand-in answers from this process, so it must keep running.
    const run = async (...args: string[]) => {
      const child = Bun.spawn([outfile, "app", ...args], { env: appEnv, cwd: dir, stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      return { code: await child.exited, out, err };
    };
    try {
      expect((await run("guide")).out).toStartWith("# Coral apps\n");
      expect((await run("new", "tasks")).code).toBe(0);
      const checked = await run("check", "tasks");
      expect(checked.code).toBe(0);
      expect(checked.out).toContain("No problems.");
      expect((await run("call", "tasks", "POST", "items", '{"text":"Ship it"}')).out).toBe('{"id":1}\n');
      expect(JSON.parse((await run("call", "tasks", "GET", "items")).out)).toMatchObject([{ id: 1, text: "Ship it", done: false }]);

      const child = Bun.spawn([outfile, "app", "serve", "tasks", "--json"], { env: appEnv, cwd: dir, stdin: "pipe", stdout: "pipe" });
      const { url, problems } = (await lines(child.stdout)()) as { url: string; problems: unknown[] };
      expect(problems).toEqual([]);
      const page = await fetch(url).then((r) => r.text());
      // React, React DOM and coral's modules come from the program, at the addresses the import map gives.
      const map = JSON.parse(/<script type="importmap"[^>]*>(.*?)<\/script>/s.exec(page)![1]!) as { imports: Record<string, string> };
      expect(Object.keys(map.imports).sort()).toEqual(["@hraness/coral/page", "@hraness/coral/ui", "react", "react-dom", "react-dom/client", "react/jsx-runtime"]);
      for (const path of [...Object.values(map.imports), /"(\/[0-9a-f]{32}\/coral\/build\/[0-9a-f]+\/main\.js)"/.exec(page)![1]!]) {
        const r = await fetch(new URL(path, url));
        expect([path, r.status]).toEqual([path, 200]);
        expect(r.headers.get("content-type")).toMatch(/^text\/javascript; ?charset=utf-8$/);
      }
      expect(await fetch(new URL("api/items", url)).then((r) => r.json())).toMatchObject([{ text: "Ship it" }]);
      child.stdin.end();
      expect(await child.exited).toBe(0);

      // A package named only as the code runs can't be checked ahead. It fails, still without asking npm.
      writeFileSync(join(dir, "apps", "tasks", "server.ts"), `export default () => ({ async api() { const name = ["left", "pad"].join("-"); return new Response(String(await import(name))); } });\n`);
      const lazy = await run("call", "tasks", "GET", "anything");
      expect(lazy.code).toBe(1);
      expect(lazy.out).toContain("Cannot find package 'left-pad'");
      expect(asked).toEqual([]);
    } finally {
      registry.stop(true);
    }
  }, 90_000);
});
