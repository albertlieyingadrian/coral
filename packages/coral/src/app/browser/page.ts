/**
 * `@hraness/coral/page`: what an app's page uses to talk to its server.
 *
 *   import { api, useData } from "@hraness/coral/page";
 *   const { data } = useData<Item[]>("items");     // GET api/items, and again whenever the data changes
 *   await api("items", { body: { text: "Milk" } }); // POST api/items with a JSON body
 *
 * Paths are under the app's `api/`: "items" and "/api/items" name the same thing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { changedHere, events } from "./live.js";

const coral = new URL("./", import.meta.url);

/** The app's root address, ending in `/`. Relative links in the page start here. */
export const root = new URL("../", coral).href;

export interface AppInfo {
  id: string;
  name: string;
  icon: string;
  api: number;
  description?: string;
}

function readApp(): AppInfo {
  try {
    const found = JSON.parse(document.querySelector('meta[name="coral-app"]')?.getAttribute("content") ?? "null") as AppInfo | null;
    if (found?.id) return found;
  } catch {
    // fall through
  }
  return { id: "", name: document.title, icon: "app", api: 1 };
}

/** The app this page belongs to. */
export const app: AppInfo = readApp();

/** A call the server refused: `status` is the HTTP status, `body` what it sent. */
export class ApiError extends Error {
  override name = "ApiError";
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message);
  }
}

export interface ApiInit extends Omit<RequestInit, "body"> {
  /** A plain value goes as JSON. Strings, FormData, Blobs, URLSearchParams and bytes go as they are. */
  body?: unknown;
}

function apiPath(path: string): string {
  const clean = path.replace(/^\/+/, "");
  return clean === "api" || clean.startsWith("api/") || clean.startsWith("api?") ? clean : `api/${clean}`;
}

/** The full address of a path under the app's `api/`, for a link or an `<img>`. */
export function url(path: string): string {
  return new URL(apiPath(path), root).href;
}

function passesAsIs(body: unknown): body is BodyInit {
  return typeof body === "string" || body instanceof Blob || body instanceof FormData || body instanceof URLSearchParams || body instanceof ArrayBuffer || ArrayBuffer.isView(body);
}

/**
 * Call the app's server. JSON answers come back parsed, text as a string, anything else as a Blob.
 * A status of 400 or more throws an ApiError carrying the server's `error` message. After a call
 * that changes something, the page's `useData` readers load again.
 */
export async function api<T = unknown>(path: string, init: ApiInit = {}): Promise<T> {
  const { body, ...rest } = init;
  const headers = new Headers(rest.headers);
  let payload: BodyInit | undefined;
  if (body !== undefined) {
    if (passesAsIs(body)) payload = body;
    else {
      payload = JSON.stringify(body);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
  }
  const method = (rest.method ?? (body === undefined ? "GET" : "POST")).toUpperCase();
  const response = await fetch(url(path), { ...rest, method, headers, body: payload });
  const type = response.headers.get("content-type") ?? "";
  const value: unknown =
    response.status === 204 || method === "HEAD"
      ? null
      : type.includes("json")
        ? await response.json().catch(() => null)
        : type.startsWith("text/")
          ? await response.text()
          : await response.blob();
  if (!response.ok) {
    const said = value && typeof value === "object" && "error" in value ? String((value as { error: unknown }).error) : typeof value === "string" && value ? value.slice(0, 500) : "";
    throw new ApiError(said || `${method} ${apiPath(path)} answered ${response.status}`, response.status, value);
  }
  if (method !== "GET" && method !== "HEAD") changedHere();
  return value as T;
}

/** Call `fn` whenever the app's data changes, from this page, another page, an agent or the server. Returns a function that stops it. */
export function onChange(fn: () => void): () => void {
  events.addEventListener("changed", fn);
  return () => events.removeEventListener("changed", fn);
}

/** Markdown as HTML that is safe to put in the page with `innerHTML`. */
export async function markdown(text: string): Promise<string> {
  const response = await fetch(new URL("markdown", coral), { method: "POST", headers: { "content-type": "text/markdown" }, body: text });
  if (!response.ok) throw new ApiError("Markdown could not be rendered.", response.status, null);
  return response.text();
}

export interface Data<T> {
  /** The latest answer for this path; undefined until the first one arrives. */
  data: T | undefined;
  error: Error | null;
  loading: boolean;
  /** Load again now. */
  reload(): void;
}

/**
 * Read a path under the app's `api/`, and read it again whenever the app's data changes. The last
 * answer stays on screen while a new one loads. Pass null to read nothing.
 */
export function useData<T = unknown>(path: string | null, options: { live?: boolean } = {}): Data<T> {
  const [state, setState] = useState<{ path: string | null; data?: T; error: Error | null; loading: boolean }>({ path, error: null, loading: path !== null });
  const latest = useRef(0);
  const control = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    if (path === null) return;
    const mine = ++latest.current;
    control.current?.abort();
    const abort = (control.current = new AbortController());
    setState((s) => (s.path === path ? { ...s, loading: true } : { path, error: null, loading: true }));
    api<T>(path, { signal: abort.signal }).then(
      (data) => {
        if (mine === latest.current) setState({ path, data, error: null, loading: false });
      },
      (error: unknown) => {
        if (mine !== latest.current || abort.signal.aborted) return;
        setState((s) => ({ path, data: s.path === path ? s.data : undefined, error: error instanceof Error ? error : new Error(String(error)), loading: false }));
      },
    );
  }, [path]);
  const live = options.live !== false;
  useEffect(() => {
    load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = live
      ? onChange(() => {
          clearTimeout(timer);
          timer = setTimeout(load, 30);
        })
      : () => {};
    return () => {
      off();
      clearTimeout(timer);
      latest.current++;
      control.current?.abort();
    };
  }, [load, live]);
  const same = state.path === path;
  return { data: same ? state.data : undefined, error: same ? state.error : null, loading: same ? state.loading : path !== null, reload: load };
}
