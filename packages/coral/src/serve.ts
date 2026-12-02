/**
 * A local web server that only its owner can reach.
 *
 * - It listens on 127.0.0.1 alone.
 * - Every page and call lives under a random path made for this run, so another site cannot
 *   guess an address to send a request to.
 * - The Host header must name this server, which stops DNS rebinding.
 * - A call that changes something must come from this server's own pages: the Origin header
 *   has to match and the body has to be JSON, which a cross-site form cannot send.
 * - Responses carry a strict Content Security Policy and send no Referer, so the secret path
 *   never leaks to a site the page links to.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";

/** Built page files by path, such as `index.html` and `app.js`, for a program that carries its page inside it. */
export type Assets = Readonly<Record<string, Uint8Array<ArrayBuffer>>>;

/** What a call can ask of the server that answers it. */
export interface CallContext {
  /**
   * Keep this request open while it sends nothing, such as a stream of events. Otherwise the
   * connection closes once it has been quiet for the server's idle timeout, 10 seconds by default.
   */
  keepOpen(): void;
}

export interface LocalApp {
  /** Handle an API call; `path` is relative to the secret prefix, e.g. `/api/links`. Return null for 404. */
  api(request: Request, path: string, url: URL, context: CallContext): Response | null | Promise<Response | null>;
  /** The built page served at the prefix, as a folder or as files in memory; `index.html` answers `/`. */
  assets?: string | Assets;
}

export interface ServeOptions {
  port?: number;
  /** The secret path segment; a random one by default. */
  secret?: string;
  csp?: string;
  /** Seconds a quiet connection stays open, 10 by default. A call that sends nothing for longer uses `keepOpen`. */
  idleTimeout?: number;
}

export const DEFAULT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".map": "application/json",
};

function headers(csp: string, extra: Record<string, string> = {}): Headers {
  return new Headers({
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    ...extra,
  });
}

export function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

export interface Served {
  url: string;
  port: number;
  secret: string;
  stop(): void;
}

/**
 * Whether a request to a server on `port` whose pages live under `prefix` may go on: null when it
 * may, else the status to refuse it with. The Host must name this server, the path must start with
 * the secret prefix, and a request from a page must come from this server's own origin. A call that
 * changes something must say its origin; with `jsonBodies` its body must also be JSON.
 */
export function refusal(request: Request, url: URL, port: number, prefix: string, options: { jsonBodies?: boolean } = {}): 403 | 404 | null {
  const host = request.headers.get("host") ?? "";
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 403;
  if (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) return 404;
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return 403;
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return 403;
  if (request.method !== "GET" && request.method !== "HEAD") {
    if (origin === null) return 403;
    if (options.jsonBodies && !(request.headers.get("content-type") ?? "").startsWith("application/json")) return 403;
  }
  return null;
}

export function serveLocal(app: LocalApp, options: ServeOptions = {}): Served {
  const secret = options.secret ?? randomBytes(16).toString("hex");
  const csp = options.csp ?? DEFAULT_CSP;
  const prefix = `/${secret}`;
  let port = 0;
  const deny = (status: number) => new Response(status === 404 ? "Not found" : "Forbidden", { status, headers: headers(csp, { "Content-Type": "text/plain" }) });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port ?? 0,
    idleTimeout: options.idleTimeout ?? 10,
    async fetch(request, server) {
      const url = new URL(request.url);
      const refused = refusal(request, url, port, prefix, { jsonBodies: true });
      if (refused) return deny(refused);
      const path = url.pathname.slice(prefix.length) || "/";
      if (path.startsWith("/api/")) {
        const response = await app.api(request, path, url, { keepOpen: () => server.timeout(request, 0) });
        if (!response) return deny(404);
        const out = new Response(response.body, { status: response.status, headers: headers(csp) });
        response.headers.forEach((value, key) => out.headers.set(key, value));
        out.headers.set("Cache-Control", "no-store");
        return out;
      }
      if (!app.assets) return deny(404);
      if (url.pathname === prefix) return new Response(null, { status: 308, headers: headers(csp, { Location: prefix + "/" }) });
      const rel = path === "/" ? "index.html" : decodeURIComponent(path.slice(1));
      let body: Blob | Uint8Array<ArrayBuffer>;
      if (typeof app.assets === "string") {
        const file = normalize(join(app.assets, rel));
        if (!file.startsWith(normalize(app.assets) + sep) || !existsSync(file) || !statSync(file).isFile()) return deny(404);
        body = new Blob([readFileSync(file)]);
      } else {
        const found = Object.hasOwn(app.assets, rel) ? app.assets[rel] : undefined;
        if (!found) return deny(404);
        body = found;
      }
      return new Response(body, {
        headers: headers(csp, { "Content-Type": TYPES[extname(rel)] ?? "application/octet-stream", "Cache-Control": rel === "index.html" ? "no-store" : "private, max-age=60" }),
      });
    },
  });
  port = server.port!;
  return { url: `http://127.0.0.1:${port}${prefix}/`, port, secret, stop: () => server.stop(true) };
}
