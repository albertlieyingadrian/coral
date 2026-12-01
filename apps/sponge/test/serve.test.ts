import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { json, serveLocal } from "@hraness/coral/serve";
import { caller } from "../src/cli.ts";
import { indexTranscripts } from "../src/indexer.ts";
import { getSearch, report } from "../src/feedback.ts";
import { search } from "../src/search.ts";
import { linksApi } from "../src/server.ts";
import { LinksStore } from "../src/store.ts";
import { AT_FIXTURE, OWNER, tempDir, writeFixture } from "./fixture.ts";

interface Raw {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** Send an HTTP request byte for byte, so tests can set Host, Origin and Sec-Fetch-Site freely. */
function raw(port: number, lines: string[], body = ""): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1");
    let data = "";
    socket.on("data", (d) => (data += d.toString("utf8")));
    socket.on("error", reject);
    socket.on("end", () => {
      const [head, ...rest] = data.split("\r\n\r\n");
      const [status, ...headerLines] = head!.split("\r\n");
      const headers: Record<string, string> = {};
      for (const h of headerLines) {
        const i = h.indexOf(":");
        headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1).trim();
      }
      resolve({ status: Number(status!.split(" ")[1]), headers, body: rest.join("\r\n\r\n") });
    });
    const extra = body ? [`Content-Length: ${Buffer.byteLength(body)}`] : [];
    socket.write([...lines, ...extra, "Connection: close", "", body].join("\r\n"));
  });
}

const dir = tempDir("links-serve-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const assets = join(dir, "assets");
mkdirSync(assets);
writeFileSync(join(assets, "index.html"), "<!doctype html><title>t</title>");
writeFileSync(join(dir, "outside.txt"), "outside");

const served = serveLocal({ assets, api: (request, path) => (path === "/api/ping" ? json({ ok: true, method: request.method }) : null) });
const { port, secret } = served;
afterAll(() => served.stop());
const host = `Host: 127.0.0.1:${port}`;
const own = `Origin: http://127.0.0.1:${port}`;

describe("the local server", () => {
  test("answers its own page and calls, with strict headers", async () => {
    const r = await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, host]);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, method: "GET" });
    expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(r.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers["access-control-allow-origin"]).toBeUndefined();
    const page = await raw(port, [`GET /${secret}/ HTTP/1.1`, `Host: localhost:${port}`]);
    expect(page.status).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
  });

  test("hides everything without the secret path", async () => {
    expect((await raw(port, ["GET /api/ping HTTP/1.1", host])).status).toBe(404);
    expect((await raw(port, [`GET /${secret.slice(0, -1)}x/api/ping HTTP/1.1`, host])).status).toBe(404);
    expect((await raw(port, [`GET /${secret}x/api/ping HTTP/1.1`, host])).status).toBe(404);
  });

  test("refuses another host name (DNS rebinding)", async () => {
    expect((await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, `Host: evil.example:${port}`])).status).toBe(403);
    expect((await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, "Host: 127.0.0.1"])).status).toBe(403);
  });

  test("refuses other sites, even for reads", async () => {
    expect((await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, host, "Origin: https://evil.example"])).status).toBe(403);
    expect((await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, host, "Sec-Fetch-Site: cross-site"])).status).toBe(403);
    expect((await raw(port, [`GET /${secret}/api/ping HTTP/1.1`, host, "Origin: null"])).status).toBe(403);
  });

  test("changes need this server's origin and a JSON body", async () => {
    const post = (headers: string[]) => raw(port, [`POST /${secret}/api/ping HTTP/1.1`, host, ...headers], "{}");
    expect((await post(["Content-Type: application/json"])).status).toBe(403);
    expect((await post([own, "Content-Type: text/plain"])).status).toBe(403);
    expect((await post([own, "Content-Type: application/x-www-form-urlencoded"])).status).toBe(403);
    expect((await post([own, "Content-Type: application/json"])).status).toBe(200);
  });

  test("serves only files inside its folder", async () => {
    for (const path of ["../outside.txt", "..%2foutside.txt", "%2e%2e/outside.txt", "..%252foutside.txt"])
      expect((await raw(port, [`GET /${secret}/${path} HTTP/1.1`, host])).status).not.toBe(200);
  });

  test("keeps a quiet stream open when the call asks, and closes one that doesn't", async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    const held: ReadableStreamDefaultController<Uint8Array>[] = [];
    const streams = serveLocal(
      {
        assets,
        api: (_request, path, _url, context) => {
          if (path !== "/api/held" && path !== "/api/quiet") return null;
          if (path === "/api/held") context.keepOpen();
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encode("retry: 2000\n\n"));
              if (path === "/api/held") held.push(controller);
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        },
      },
      { idleTimeout: 1 },
    );
    try {
      const base = `http://127.0.0.1:${streams.port}/${streams.secret}`;
      const kept = (await fetch(`${base}/api/held`)).body!.getReader();
      const quiet = (await fetch(`${base}/api/quiet`)).body!.getReader();
      await kept.read();
      await quiet.read();
      // Sending nothing, the plain call is cut after the idle timeout (a few seconds at 1)...
      expect(await quiet.read().then((r) => r.done, () => true)).toBe(true);
      // ...while the one that asked still delivers.
      held[0]!.enqueue(encode("event: change\ndata: {}\n\n"));
      expect(new TextDecoder().decode((await kept.read()).value)).toBe("event: change\ndata: {}\n\n");
    } finally {
      streams.stop();
    }
  }, 15_000);
});

describe("the links API", () => {
  test("lists, saves and archives", async () => {
    const store = new LinksStore(join(dir, "store", "sponge.sqlite"), OWNER, AT_FIXTURE);
    await indexTranscripts(store, { roots: writeFixture(join(dir, "home")) });
    const s = serveLocal({ api: linksApi(store) });
    try {
      const get = (path: string) => raw(s.port, [`GET /${s.secret}${path} HTTP/1.1`, `Host: 127.0.0.1:${s.port}`]).then((r) => JSON.parse(r.body));
      const post = (path: string, body: unknown) =>
        raw(s.port, [`POST /${s.secret}${path} HTTP/1.1`, `Host: 127.0.0.1:${s.port}`, `Origin: http://127.0.0.1:${s.port}`, "Content-Type: application/json"], JSON.stringify(body));
      const reading = await get("/api/links?view=reading");
      expect(reading.hits.length).toBe(reading.counts.reading);
      expect(reading.hits[0].best.who).toBeString();
      const found = await get("/api/links?q=checkpoints");
      expect(found.hits.length).toBeGreaterThan(0);
      const saved = await post("/api/save", { url: "https://www.sqlite.org/lang_vacuum.html", note: "VACUUM INTO for snapshots" });
      expect(saved.status).toBe(200);
      const k = JSON.parse(saved.body).link.key;
      expect((await post("/api/mark", { key: k, field: "archived", value: true })).status).toBe(200);
      expect((await post("/api/mark", { key: k, field: "nonsense", value: 1 })).status).toBe(400);
      expect((await post("/api/save", { url: "javascript:alert(1)" })).status).toBe(400);
      expect((await get("/api/links?view=archived")).hits.map((h: any) => h.link.key)).toContain(k);
    } finally {
      s.stop();
      store.close();
    }
  });
});

describe("opening a result from the page", () => {
  test("after a search counts as one find, however many results are opened; from a list it counts as reading", async () => {
    const store = new LinksStore(join(dir, "opened", "sponge.sqlite"), OWNER, AT_FIXTURE);
    await indexTranscripts(store, { roots: writeFixture(join(dir, "opened-home")) });
    const s = serveLocal({ api: linksApi(store) });
    try {
      const post = (body: unknown) =>
        raw(s.port, [`POST /${s.secret}/api/opened HTTP/1.1`, `Host: 127.0.0.1:${s.port}`, `Origin: http://127.0.0.1:${s.port}`, "Content-Type: application/json"], JSON.stringify(body));
      const hits = search(store, { text: "checkpoint" }).map((h) => h.link.key);
      const filters = { view: "all", kinds: ["docs", 7], by: "nobody" };
      const first = await post({ key: hits[0], query: " checkpoint ", filters, shown: hits });
      expect(first.status).toBe(200);
      const id = JSON.parse(first.body).search;
      expect(getSearch(store, id)).toMatchObject({ by: { kind: "human", app: "panel" }, command: "page", query: "checkpoint", filters: { view: "all", kinds: ["docs"] }, results: hits });
      expect(JSON.parse((await post({ key: hits[1], query: "checkpoint", filters, shown: hits, search: id })).body).search).toBe(id);
      expect(JSON.parse((await post({ key: hits[0] })).body).search).toBeNull();
      expect((await post({ key: "https://not-in-the-store.example/" })).status).toBe(404);
      const r = report(store, { since: "2026-11-01T00:00:00.000Z" });
      expect(r.people).toMatchObject({ searches: 1, opened: 3, openedFromSearch: 1, openedFromList: 1 });
      expect(r.finds).toBe(1);
    } finally {
      s.stop();
      store.close();
    }
  });
});

describe("who runs the command", () => {
  test("an agent session or a person", () => {
    expect(caller({ CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "abc" })).toEqual({ by: { kind: "agent", provider: "anthropic", app: "claude-code" }, session: "abc" });
    expect(caller({ CODEX_THREAD_ID: "t1" }).by.app).toBe("codex");
    expect(caller({}).by.kind).toBe("human");
  });
});
