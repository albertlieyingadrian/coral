/**
 * The file viewer: posts' files, served from a port of their own.
 *
 * A file post opens here rather than on Sponge's page, so nothing an agent posts can call Sponge:
 * it loads from another origin, and Sponge's API refuses other origins (`serveLocal` in
 * @hraness/coral/serve). Each version's files sit under a folder of their own in the address,
 * `/<post id>.<signature>/`. The signature is made with a key that lives only as long as this
 * server, so an address can't be guessed, nothing lists posts, and an address from an earlier run
 * stops working.
 *
 * - An HTML page or an SVG runs its scripts in a sandbox: an origin of its own, no storage, and
 *   only its own post's files to load. No network, no other post, no Sponge.
 * - Markdown becomes a page with scripts off.
 * - Anything else goes out as the type its name says, and is never read as a page.
 * - Only the files a post lists are served, and names match as a Mac matches them (case and
 *   Unicode form don't count), so a page's links work here as they did where it was made.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileType, type PostFile } from "./posts.ts";

/** A version of a post as the viewer needs it. */
export interface ViewedPost {
  title: string;
  files: PostFile[];
  /** Where its files are; null when they are no longer on this Mac. */
  folder: string | null;
}

export interface Viewer {
  /** `http://127.0.0.1:PORT`, where posted files load. */
  origin: string;
  port: number;
  /** Where a version's files start, ending in a slash. */
  root(id: string): string;
  /** Where a post opens: its one file, its page, or the list of its files. Null when its files are not here. */
  address(post: { id: string; files: readonly PostFile[]; entry: string | null; filesHere: boolean }): string | null;
  stop(): void;
}

export interface ViewerOptions {
  port?: number;
  /** The signing key; a random one by default, so addresses last as long as this server. */
  key?: Uint8Array;
}

const TOKEN = /^\/([0-9a-f]{16})\.([0-9a-f]{32})(\/.*)?$/;

/** What a page may load: its own post's files, and nothing from anywhere else. */
function pagePolicy(root: string, sandboxed: boolean): string {
  const policy = [
    "default-src 'none'",
    `script-src ${root} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:`,
    `style-src ${root} 'unsafe-inline'`,
    `img-src ${root} data: blob:`,
    `font-src ${root} data:`,
    `media-src ${root} data: blob:`,
    `connect-src ${root}`,
    `worker-src ${root} blob:`,
    `frame-src ${root} blob:`,
    "form-action 'none'",
    "base-uri 'none'",
  ];
  // No allow-same-origin: each page gets an origin of its own, so it shares no storage with other
  // posts and can't reach into them. Forms may run their scripts but never send anything.
  if (sandboxed) policy.push("sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads");
  return policy.join("; ");
}

/** Markdown, the list of a post's files and the viewer's own messages: no scripts at all. */
function stillPolicy(root: string | null): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    root ? `img-src ${root} data:` : "img-src data:",
    `media-src ${root ?? "'none'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    "sandbox allow-popups allow-popups-to-escape-sandbox allow-downloads",
  ].join("; ");
}

const STYLE = `:root{color-scheme:light dark;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;--line:color-mix(in srgb,CanvasText 16%,transparent);--soft:color-mix(in srgb,CanvasText 6%,transparent);--dim:color-mix(in srgb,CanvasText 62%,transparent)}
body{margin:0;background:Canvas;color:CanvasText}
main{max-width:46rem;margin:0 auto;padding:28px 20px 64px;overflow-wrap:break-word}
h1,h2,h3,h4{line-height:1.25;margin:1.6em 0 .6em}h1{font-size:1.7em;margin-top:.3em}h2{font-size:1.3em}h3{font-size:1.1em}
a{color:LinkText}
code,pre,kbd{font:.88em/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
code{background:var(--soft);padding:.1em .3em;border-radius:4px}
pre{background:var(--soft);padding:12px 14px;border-radius:8px;overflow-x:auto}pre code{background:none;padding:0}
table{border-collapse:collapse;display:block;overflow-x:auto;margin:1em 0}
th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}th{background:var(--soft)}
img,video{max-width:100%;height:auto}
blockquote{margin:1em 0;padding-left:14px;border-left:3px solid var(--line);color:var(--dim)}
hr{border:0;border-top:1px solid var(--line);margin:2em 0}
li.task-list-item{list-style:none}li.task-list-item input{margin:0 .45em 0 -1.4em}
.note{color:var(--dim)}
.files{list-style:none;padding:0;margin:1em 0}
.files li{display:flex;gap:12px;align-items:baseline;padding:7px 0;border-bottom:1px solid var(--line)}
.files .size{margin-left:auto;color:var(--dim);font-variant-numeric:tabular-nums;white-space:nowrap}
.files img{display:block;max-height:160px;margin-top:6px;border-radius:6px}`;

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

/** A file's path in an address. */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/** How a Mac compares names. */
const nameKey = (path: string) => path.normalize("NFC").toLowerCase();

function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

/**
 * Markdown as a page. Raw HTML stays, so `<details>` and `<br>` work, but the page runs no
 * scripts and loads nothing from outside the post. Tags that would act on the page as a whole (a
 * refresh, a base address, an outside style sheet) are shown as text.
 */
export function markdownPage(title: string, text: string): string {
  const html = Bun.markdown.html(text, { tagFilter: true, headings: { ids: true }, autolinks: true });
  return page(title, html.replace(/<(?=\/?(?:meta|base|link)\b)/gi, "&lt;"));
}

function listPage(post: ViewedPost): string {
  const items = post.files.map((f) => {
    const href = escape(encodePath(f.path));
    const image = fileType(f.path)?.type.startsWith("image/");
    return `<li><div><a href="${href}">${escape(f.path)}</a>${image ? `<a href="${href}"><img src="${href}" alt="" loading="lazy"></a>` : ""}</div><span class="size">${size(f.bytes)}</span></li>`;
  });
  return page(post.title, `<h1>${escape(post.title)}</h1><p class="note">${post.files.length} files</p><ul class="files">${items.join("")}</ul>`);
}

export function serveViewer(find: (id: string) => ViewedPost | null, options: ViewerOptions = {}): Viewer {
  const key = options.key ?? randomBytes(32);
  const sign = (id: string) => createHmac("sha256", key).update(id).digest("hex").slice(0, 32);
  let port = 0;
  const own = () => [`127.0.0.1:${port}`, `localhost:${port}`];
  const root = (id: string) => `http://127.0.0.1:${port}/${id}.${sign(id)}/`;

  const common = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cache-Control": "no-store" };
  const message = (status: number, text: string, base: string | null) =>
    new Response(page("Sponge", `<p class="note">${escape(text)}</p>`), {
      status,
      headers: { ...common, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": stillPolicy(base) },
    });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    fetch(request) {
      const url = new URL(request.url);
      const host = request.headers.get("host") ?? "";
      if (!own().includes(host)) return new Response("Forbidden", { status: 403, headers: common });
      const m = TOKEN.exec(url.pathname);
      const id = m?.[1];
      if (!m || !id || !timingSafeEqual(Buffer.from(m[2]!), Buffer.from(sign(id)))) return new Response("Not found", { status: 404, headers: common });
      // The addresses inside a post, as this request reached them (127.0.0.1 or localhost).
      const base = `http://${host}/${id}.${m[2]}/`;
      // A page's own scripts may read its files; to its sandboxed origin they are another origin's.
      const shared = { ...common, "Access-Control-Allow-Origin": "*" };
      if (request.method === "OPTIONS")
        return new Response(null, { status: 204, headers: { ...shared, "Access-Control-Allow-Methods": "GET, HEAD", "Access-Control-Allow-Headers": "*" } });
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: { ...common, Allow: "GET, HEAD" } });
      if (m[3] === undefined) return new Response(null, { status: 308, headers: { ...common, Location: base } });
      const post = find(id);
      if (!post) return message(404, "This post is no longer in Sponge.", null);
      if (!post.folder) return message(410, `The files of “${post.title}” are no longer on this Mac.`, null);
      let rel: string;
      try {
        rel = decodeURIComponent(m[3].slice(1));
      } catch {
        return message(404, "That file is not in this post.", base);
      }
      const byName = new Map(post.files.map((f) => [nameKey(f.path), f]));
      // A folder opens on its index.html. The post's top shows its files when it has none.
      if (rel === "" || rel.endsWith("/")) {
        const index = byName.get(nameKey(`${rel}index.html`));
        if (!index) {
          if (rel !== "") return message(404, "That folder has no index.html.", base);
          return new Response(listPage(post), { headers: { ...shared, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": stillPolicy(base) } });
        }
        rel = index.path;
      }
      const file = byName.get(nameKey(rel));
      if (!file) return message(404, "That file is not in this post.", base);
      const disk = join(post.folder, file.path);
      if (!lstatSync(disk, { throwIfNoEntry: false })?.isFile()) return message(410, `The files of “${post.title}” are no longer on this Mac.`, null);
      const type = fileType(file.path)?.type ?? "application/octet-stream";
      const headers: Record<string, string> = { ...shared };
      if (type === "text/markdown") {
        const title = post.files.length === 1 ? post.title : `${file.path} · ${post.title}`;
        headers["Content-Type"] = "text/html; charset=utf-8";
        headers["Content-Security-Policy"] = stillPolicy(base);
        return new Response(markdownPage(title, readFileSync(disk, "utf8")), { headers });
      }
      if (type === "text/html" || type === "image/svg+xml") {
        headers["Content-Type"] = type === "text/html" ? "text/html; charset=utf-8" : type;
        headers["Content-Security-Policy"] = pagePolicy(base, true);
      } else if (type === "text/javascript") {
        // As a worker, a script keeps to the post's files too.
        headers["Content-Type"] = "text/javascript; charset=utf-8";
        headers["Content-Security-Policy"] = pagePolicy(base, false);
      } else if (fileType(file.path)?.text) {
        // Shown as text where a browser would download it (CSV) or read it as a page (XML).
        headers["Content-Type"] = type === "text/css" || type === "application/json" ? `${type}; charset=utf-8` : "text/plain; charset=utf-8";
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      } else {
        // Images, sound, video, fonts and PDFs run nothing. A PDF gets no policy: browsers
        // refuse to show one in a sandbox.
        headers["Content-Type"] = type;
        if (type !== "application/pdf") headers["Content-Security-Policy"] = `default-src 'none'; img-src ${base}; media-src ${base}; style-src 'unsafe-inline'; sandbox`;
      }
      return new Response(Bun.file(disk), { headers });
    },
  });
  port = server.port!;

  return {
    origin: `http://127.0.0.1:${port}`,
    port,
    root,
    address(p) {
      if (!p.filesHere || !p.files.length) return null;
      if (p.files.length === 1) return root(p.id) + encodePath(p.files[0]!.path);
      const entry = p.entry && p.files.some((f) => f.path === p.entry) ? p.entry : null;
      if (entry && /\.(html?|md|markdown|svg)$/i.test(entry)) return root(p.id) + encodePath(entry);
      return root(p.id);
    },
    stop: () => server.stop(true),
  };
}
