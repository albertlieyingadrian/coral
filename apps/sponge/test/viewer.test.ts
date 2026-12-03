/**
 * The file viewer: posted files, from a port of their own, each post in a sandbox that reaches only
 * its own files. Every store, post and file here is made up.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { StoreEvents } from "../src/events.ts";
import { asFile, type GatheredFile, type PostInput } from "../src/posts.ts";
import { linksApi } from "../src/server.ts";
import { LinksStore } from "../src/store.ts";
import type { Principal } from "../src/types.ts";
import { markdownPage, serveViewer, type Viewer } from "../src/viewer.ts";
import { OWNER, tempDir } from "./fixture.ts";

const dirs: string[] = [];
const viewers: Viewer[] = [];
afterAll(() => {
  for (const v of viewers) v.stop();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const NOW = new Date(Date.UTC(2026, 10, 20, 12, 0, 0));
const CLAUDE: Principal = { kind: "agent", provider: "anthropic", app: "claude-code" };
const bytes = (s: string) => new TextEncoder().encode(s);
const newId = () => randomBytes(8).toString("hex");
/** The start of a PNG, enough for its name to say what it is. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function storeIn(): LinksStore {
  const dir = realpathSync(tempDir("sponge-viewer-"));
  dirs.push(dir);
  return new LinksStore(join(dir, "store", "sponge.sqlite"), OWNER, { now: () => NOW });
}

function put(store: LinksStore, files: GatheredFile[], title = "Coverage by package"): string {
  const input: PostInput = {
    id: newId(), at: NOW.toISOString(), by: CLAUDE, session: "session-a", kind: "file", title, scope: "github.com/acme/widgets", place: "acme/widgets",
    files: files.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
  };
  const data = new Map(files.map((f) => [f.path, f.data]));
  store.posts.add(input, "cli", (f) => data.get(f.path)!);
  return input.id;
}

function viewerOf(store: LinksStore, key?: Uint8Array): Viewer {
  const v = serveViewer((id) => store.posts.filesOf(id), { key });
  viewers.push(v);
  return v;
}

const REPORT = [
  asFile("index.html", bytes(`<!doctype html><title>Coverage</title><link rel="stylesheet" href="style.css"><script src="app.js"></script><p>Three packages fell under 80%.</p>`)),
  asFile("app.js", bytes(`fetch("data.csv").then((r) => r.text()).then(console.log);`)),
  asFile("style.css", bytes("p { color: teal }")),
  asFile("data.csv", bytes("package,coverage\nparser,71\n")),
  asFile("chart.png", PNG),
  asFile("chart.svg", bytes(`<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>`)),
  asFile("notes.md", bytes("# Notes\n")),
  asFile("sub/index.html", bytes("<!doctype html><title>Sub</title><p>Below</p>")),
  asFile("paper.pdf", bytes("%PDF-1.4\n%%EOF\n")),
];

const SUMMARY = `# What changed

<script>document.title = "ran"</script>
<meta http-equiv="refresh" content="0;url=https://example.org/away">
<base href="https://example.org/">
<link rel="stylesheet" href="https://example.org/x.css">

See https://example.org/docs and [the chart](chart.png).

<details><summary>More</summary>Kept as HTML.</details>
`;

describe("addresses", () => {
  const store = storeIn();
  const report = put(store, REPORT);
  const viewer = viewerOf(store);
  const root = viewer.root(report);

  test("each version sits under a signed folder; nothing else answers", async () => {
    expect(viewer.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(root).toMatch(new RegExp(`^${viewer.origin}/${report}\\.[0-9a-f]{32}/$`));
    expect((await fetch(`${root}index.html`)).status).toBe(200);
    // A wrong signature, a signature from another run, and no signature at all.
    expect((await fetch(`${viewer.origin}/${report}.${"0".repeat(32)}/index.html`)).status).toBe(404);
    const earlier = new URL(viewerOf(store).root(report)).pathname;
    expect((await fetch(`${viewer.origin}${earlier}index.html`)).status).toBe(404);
    expect((await fetch(`${viewer.origin}/${report}/index.html`)).status).toBe(404);
    expect((await fetch(`${viewer.origin}/`)).status).toBe(404);
  });

  test("the same key gives the same addresses", () => {
    const key = randomBytes(32);
    expect(new URL(viewerOf(store, key).root(report)).pathname).toBe(new URL(viewerOf(store, key).root(report)).pathname);
  });

  test("only this Mac's own names for it, only reading", async () => {
    expect((await fetch(`${root}index.html`, { headers: { Host: "evil.example" } })).status).toBe(403);
    expect((await fetch(`${root}index.html`, { headers: { Host: `127.0.0.1.evil.example:${viewer.port}` } })).status).toBe(403);
    const local = await fetch(`${root}index.html`, { headers: { Host: `localhost:${viewer.port}` } });
    expect(local.status).toBe(200);
    expect(local.headers.get("content-security-policy")).toContain(`connect-src http://localhost:${viewer.port}/${report}.`);
    expect((await fetch(`${root}index.html`, { method: "POST", body: "{}" })).status).toBe(405);
    expect((await fetch(`${root}index.html`, { method: "HEAD" })).status).toBe(200);
  });

  test("only the files the post lists, matched as a Mac matches names", async () => {
    expect((await fetch(`${root}INDEX.HTML`)).status).toBe(200);
    expect((await fetch(`${root}missing.html`)).status).toBe(404);
    expect((await fetch(`${root}..%2f..%2fstore%2fsponge.sqlite`)).status).toBe(404);
    expect((await fetch(`${root}%2e%2e/%2e%2e/store/sponge.sqlite`)).status).toBe(404);
    expect((await fetch(`${root}%E0%A4%A`)).status).toBe(404);
    // A folder opens on its index.html.
    expect(await fetch(`${root}sub/`).then((r) => r.text())).toContain("Below");
    expect((await fetch(`${root}nowhere/`)).status).toBe(404);
    // The post's own folder without its slash goes to it, so relative paths resolve inside it.
    const bare = await fetch(root.slice(0, -1), { redirect: "manual" });
    expect(bare.status).toBe(308);
    expect(bare.headers.get("location")).toBe(root);
  });

  test("a link has no files to serve, and a post that left Sponge is gone", async () => {
    const link = newId();
    store.posts.add({ id: link, at: NOW.toISOString(), by: CLAUDE, kind: "link", title: "Docs", url: "https://example.org/docs", scope: "github.com/acme/widgets" }, "cli");
    expect((await fetch(`${viewer.root(link)}index.html`)).status).toBe(404);
    expect((await fetch(`${viewer.root(newId())}index.html`)).status).toBe(404);
  });

  test("a range of a file, as video and sound ask for it", async () => {
    const part = await fetch(`${root}data.csv`, { headers: { Range: "bytes=0-6" } });
    expect(part.status).toBe(206);
    expect(await part.text()).toBe("package");
    expect(part.headers.get("content-range")).toBe("bytes 0-6/27");
  });
});

describe("what a file may do", () => {
  const store = storeIn();
  const report = put(store, REPORT);
  const viewer = viewerOf(store);
  const root = viewer.root(report);
  const get = (path: string) => fetch(`${root}${path}`);

  test("a page runs its scripts in a sandbox that reaches only its own post's files", async () => {
    const r = await get("index.html");
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const policy = r.headers.get("content-security-policy")!;
    expect(policy).toStartWith("default-src 'none'");
    expect(policy).toContain(`script-src ${root} 'unsafe-inline'`);
    expect(policy).toContain(`connect-src ${root};`);
    expect(policy).toContain("form-action 'none'");
    expect(policy).toContain("sandbox allow-scripts");
    // No storage shared with other posts, and no way to reach back into Sponge.
    expect(policy).not.toContain("allow-same-origin");
    expect(policy).not.toContain("allow-top-navigation");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toBe("no-store");
    // Its own scripts may read its files: to its sandboxed origin they come from another one.
    expect(r.headers.get("access-control-allow-origin")).toBe("*");
  });

  test("an SVG runs as a page does, in the same sandbox", async () => {
    const r = await get("chart.svg");
    expect(r.headers.get("content-type")).toBe("image/svg+xml");
    expect(r.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  });

  test("a script keeps to the post's files when it runs as a worker", async () => {
    const r = await get("app.js");
    expect(r.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(r.headers.get("content-security-policy")).toContain(`connect-src ${root}`);
    expect(r.headers.get("content-security-policy")).not.toContain("sandbox");
  });

  test("text shows as text, never as a page", async () => {
    expect((await get("data.csv")).headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect((await get("style.css")).headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect((await get("data.csv")).headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
  });

  test("images and other media run nothing; a PDF goes out without a policy, so it shows", async () => {
    const png = await get("chart.png");
    expect(png.headers.get("content-type")).toBe("image/png");
    expect(png.headers.get("content-security-policy")).toContain("sandbox");
    expect(new Uint8Array(await png.arrayBuffer())).toEqual(PNG);
    const pdf = await get("paper.pdf");
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-security-policy")).toBeNull();
    expect(pdf.headers.get("x-content-type-options")).toBe("nosniff");
  });
});

describe("Markdown", () => {
  const store = storeIn();
  const single = put(store, [asFile("summary.md", bytes(SUMMARY))], "What changed this week");
  const viewer = viewerOf(store);

  test("becomes a page with scripts off, and nothing in it acts on the page as a whole", async () => {
    const r = await fetch(`${viewer.root(single)}summary.md`);
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const policy = r.headers.get("content-security-policy")!;
    expect(policy).not.toContain("script-src");
    expect(policy).not.toContain("allow-scripts");
    expect(policy).toContain("sandbox allow-popups");
    const html = await r.text();
    expect(html).toContain("<title>What changed this week</title>");
    expect(html).toContain(`<h1 id="what-changed">What changed</h1>`);
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<meta http-equiv/i);
    expect(html).not.toMatch(/<base /i);
    expect(html).not.toMatch(/<link rel="stylesheet" href="https/i);
    expect(html).toContain(`<a href="https://example.org/docs">`);
    expect(html).toContain(`<a href="chart.png">the chart</a>`);
    expect(html).toContain("<details><summary>More</summary>");
  });

  test("a title is text, whatever it holds", () => {
    expect(markdownPage(`<b>"Bold"</b>`, "x")).toContain("<title>&#60;b&#62;&#34;Bold&#34;&#60;/b&#62;</title>");
  });
});

describe("where a post opens", () => {
  const store = storeIn();
  const viewer = viewerOf(store);
  const opens = (files: GatheredFile[]) => {
    const id = put(store, files);
    const view = store.posts.list({ kinds: ["file"], limit: 50 }).find((p) => p.id === id)!;
    return viewer.address(view)?.slice(viewer.root(id).length) ?? null;
  };

  test("its one file, its page, its README, or the list of its files", () => {
    expect(opens([asFile("chart.png", PNG)])).toBe("chart.png");
    expect(opens(REPORT)).toBe("index.html");
    expect(opens([asFile("README.md", bytes("# Read me")), asFile("data/a.json", bytes("{}"))])).toBe("README.md");
    expect(opens([asFile("a b.png", PNG), asFile("b.json", bytes("{}"))])).toBe("");
  });

  test("the list names every file, with images shown", async () => {
    const id = put(store, [asFile("a b.png", PNG), asFile("b.json", bytes("{}"))], "Two charts");
    const r = await fetch(viewer.root(id));
    expect(r.headers.get("content-security-policy")).not.toContain("allow-scripts");
    const html = await r.text();
    expect(html).toContain("<h1>Two charts</h1>");
    expect(html).toContain(`<a href="a%20b.png">a b.png</a>`);
    expect(html).toContain(`<img src="a%20b.png"`);
    expect(html).toContain(`<a href="b.json">b.json</a>`);
  });

  test("files no longer on this Mac say so, and open nowhere", async () => {
    const id = put(store, [asFile("index.html", bytes("<p>Gone soon</p>"))], "Gone soon");
    unlinkSync(join(store.posts.filesDir!, id, "index.html"));
    const missing = await fetch(`${viewer.root(id)}index.html`);
    expect(missing.status).toBe(410);
    expect(await missing.text()).toContain("The files of “Gone soon” are no longer on this Mac.");
    store.db.query("UPDATE posts SET files_here = 0 WHERE id = ?").run(id);
    expect((await fetch(`${viewer.root(id)}index.html`)).status).toBe(410);
    const view = store.posts.list({ kinds: ["file"], limit: 50 }).find((p) => p.id === id)!;
    expect(viewer.address(view)).toBeNull();
  });
});

describe("the page's view of a post", () => {
  test("preview reads the posted entry without opening it or handing out the viewer address", async () => {
    const store = storeIn();
    const id = put(store, REPORT);
    const api = linksApi(store);
    const url = new URL("http://127.0.0.1:9/api/post-preview?thread=" + id);
    const response = await api(new Request(url), url.pathname, url);
    expect(await response!.json()).toEqual({
      title: "Coverage by package", kind: "file", summary: "", excerpt: "Three packages fell under 80%.",
      files: REPORT.slice(0, 3).map(f => f.path), fileCount: REPORT.length,
    });
    expect(store.posts.view(id)?.openedAt).toBeNull();
    store.close();
  });

  test("clipping an excerpt preserves valid Unicode for native readers", async () => {
    const store = storeIn();
    const id = put(store, [asFile("notes.txt", bytes("a".repeat(419) + "🙂"))]);
    const url = new URL("http://127.0.0.1:9/api/post-preview?thread=" + id);
    const response = await linksApi(store)(new Request(url), url.pathname, url);
    expect((await response!.json() as { excerpt: string }).excerpt).toBe("a".repeat(419));
    store.close();
  });

  test("a file post says where it opens and where its files are; others don't", async () => {
    const store = storeIn();
    const viewer = viewerOf(store);
    const id = put(store, REPORT);
    store.posts.add({ id: newId(), at: NOW.toISOString(), by: CLAUDE, kind: "link", title: "Docs", url: "https://example.org/docs", scope: "github.com/acme/widgets" }, "cli");
    const api = linksApi(store, new StoreEvents(store), viewer);
    const url = new URL("http://127.0.0.1:9/api/posts");
    const response = await api(new Request(url), url.pathname, url);
    const { posts } = (await response!.json()) as { posts: { kind: string; view: string | null; filesAt: string | null }[] };
    expect(posts.map((p) => [p.kind, p.view, p.filesAt]).sort()).toEqual([
      ["file", `${viewer.root(id)}index.html`, viewer.root(id)],
      ["link", null, null],
    ]);
  });
});
