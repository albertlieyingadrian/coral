/** What every part of the page shares: calls to the server, the stream of changes, the shell's services, and small helpers. */
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { PostView } from "../src/posts.ts";

export type Tab = "foryou" | "posts" | "notes" | "links";

/** A post as the page's calls return it: with its author's name, and in For you whether it is new. */
export type Post = PostView & {
  who: string;
  whyHtml?: string;
  bodyHtml?: string;
  new?: boolean;
  /** The stable OH link to this post, including when its viewer address changes. */
  link: string | null;
  /** Where a file post opens, from Board's file viewer; null when its files are not here. */
  view: string | null;
  /** Where its files are, for a link to each one. */
  filesAt: string | null;
  deviceName?: string | null;
  receivedBytes?: number;
  fileAvailability?: "local" | "pending" | "onPeer" | "unavailable";
  /** Posted on another device. */
  elsewhere: boolean;
};

/** `html` comes from Coral's Markdown renderer and its snippet allowlist. */
export function MarkdownSnippet({ html, className, children }: { html?: string; className: string; children: ReactNode }) {
  return html === undefined ? <div className={className}>{children}</div>
    : <div className={`${className} snippet`} dangerouslySetInnerHTML={{ __html: html }} />;
}

/** Where a post opens: its address, or its files in the viewer. */
export const addressOf = (post: Post): string | null => post.url ?? post.view;

/** A file's path in an address. */
export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; keepalive?: boolean } = {}): Promise<T> {
  const response = await fetch(path, {
    method: init.method ?? "GET",
    headers: init.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
    keepalive: init.keepalive,
    credentials: "same-origin",
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `The server answered ${response.status}`);
  return data;
}

/** What the page's shell does for the view on screen. */
export interface Shell {
  /** Say something at the bottom of the page, with a way to take it back. */
  toast(text: string, undo?: () => void): void;
  /** Change something on the server. The view reads again on its own; the stream's echo of this change does not stop for a "Show newer" button. */
  write<T>(path: string, body: unknown, options?: { keepalive?: boolean }): Promise<T>;
  go(tab: Tab): void;
  /** The person opened a row to read it, so new items wait behind a button instead of moving it. */
  reading(on: boolean): void;
  /** The line at the bottom of the page. */
  status(text: string): void;
}

export const ShellContext = createContext<Shell | null>(null);

export function useShell(): Shell {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell outside the page's shell");
  return shell;
}

/** Read `path` now and whenever `deps` change, keeping the last answer while the next one loads. */
export function useRead<T>(path: string, deps: unknown[]): { data: T | null; error: string | null; reload(): void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<T>(path, { signal: controller.signal })
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => !controller.signal.aborted && setError((e as Error).message));
    return () => controller.abort();
  }, [path, reloads, ...deps]);
  return { data, error, reload: () => setReloads((n) => n + 1) };
}

export interface Change {
  links: boolean;
  posts: boolean;
}

/**
 * Hear about changes while the page is visible: the server says when over a stream of events, and
 * showing the page again counts as a change, since anything may have happened while it was hidden.
 * `onCount` hears how many posts wait for the person.
 */
export function useChanges(onChange: (change: Change) => void, onCount: (count: number) => void): void {
  const handlers = useRef({ onChange, onCount });
  handlers.current = { onChange, onCount };
  useEffect(() => {
    let source: EventSource | null = null;
    const read = (event: Event): { links?: unknown; posts?: unknown; new?: unknown } => {
      try {
        return JSON.parse((event as MessageEvent<string>).data) ?? {};
      } catch {
        return {};
      }
    };
    const connect = () => {
      if (source) return;
      const opened = new EventSource("api/events");
      let first = true;
      opened.addEventListener("attention", (event) => {
        const d = read(event);
        if (typeof d.new === "number") handlers.current.onCount(d.new);
      });
      opened.addEventListener("change", (event) => {
        const d = read(event);
        if (typeof d.new === "number") handlers.current.onCount(d.new);
        if (d.links || d.posts) handlers.current.onChange({ links: !!d.links, posts: !!d.posts });
      });
      // The stream dropped and came back (the server restarted, or the Mac slept): read what was missed.
      opened.addEventListener("open", () => {
        if (!first) handlers.current.onChange({ links: true, posts: true });
        first = false;
      });
      source = opened;
    };
    const disconnect = () => {
      source?.close();
      source = null;
    };
    const visibility = () => {
      if (document.visibilityState !== "visible") return disconnect();
      handlers.current.onChange({ links: true, posts: true });
      connect();
    };
    if (document.visibilityState === "visible") connect();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      disconnect();
    };
  }, []);
}

/** One selected row among `ids`, moved with j and k, kept in view. */
export function useSelection(ids: string[], first: number) {
  const [selected, setSelected] = useState<string | null>(null);
  const index = selected === null ? -1 : ids.indexOf(selected);
  useEffect(() => {
    document.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  // The search field handed over: start at the top.
  useEffect(() => {
    if (first) setSelected(ids[0] ?? null);
  }, [first]);
  return {
    selected: index === -1 ? null : selected,
    select: setSelected,
    move(step: number) {
      if (!ids.length) return;
      const next = index === -1 ? (step > 0 ? 0 : ids.length - 1) : Math.min(ids.length - 1, Math.max(0, index + step));
      setSelected(ids[next]!);
    },
    /** What to select once `id` leaves the list: the row after it, else the one before. */
    after(id: string): string | null {
      const i = ids.indexOf(id);
      return i === -1 ? null : (ids[i + 1] ?? ids[i - 1] ?? null);
    },
  };
}

/** The key went to a text field, where Escape belongs to the field. */
export function typing(event?: Event): boolean {
  const el = (event?.target ?? document.activeElement) as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
}

export function looksLikeUrl(text: string): boolean {
  const t = text.trim();
  return /^https?:\/\/\S+$/i.test(t) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(t);
}

export function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);
}

export function highlight(text: string, terms: string[]): ReactNode {
  if (!terms.length) return text;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

export function shortProject(path: string | undefined): string | undefined {
  return path?.split("/").filter(Boolean).slice(-2).join("/");
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function openLink(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

type PanelHost = { postMessage(message: unknown): void };

/** The native bridge when this page runs in OH's panel. */
function panelHost(): PanelHost | undefined {
  return (globalThis.window as { webkit?: { messageHandlers?: { sponge?: PanelHost } } } | undefined)?.webkit?.messageHandlers?.sponge;
}

/** Whether opening this post hands it to OH, which shows it in a tab beside the session. */
export const opensInPanel = (post: Post): boolean => post.kind !== "note" && panelHost() !== undefined;

/** Give OH the clicked post and its destination. The standalone library opens it in a new window. */
export function openPostAt(post: Post, to: string) {
  const host = opensInPanel(post) ? panelHost() : undefined;
  if (host) host.postMessage({ open: { thread: post.thread, kind: post.kind, title: post.title, url: to } });
  else openLink(to);
}

/** Secondary row actions leave the title and origin visible at every drawer width. */
export function RowActions({ name, children }: { name: string; children: ReactNode }) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  const close = () => { if (disclosure.current) disclosure.current.open = false; };
  return (
    <details className="row-actions" ref={disclosure}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && disclosure.current?.open) {
          event.stopPropagation();
          close();
          disclosure.current.querySelector("summary")?.focus();
        }
      }}>
      <summary aria-label={`Actions for ${name}`} title={`Actions for ${name}`}>•••</summary>
      <div className="action-list" onClick={close}>{children}</div>
    </details>
  );
}

export function size(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1e6) return `${Math.round(bytes / 1e3)} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
