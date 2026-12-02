/**
 * Every app page runs this first. It keeps the page in step with its app: the page reloads after
 * an edit to the app, hears when the app's data changes, and reports its errors to the app's host,
 * where the person and their agents can see them.
 */

const coral = new URL("./", import.meta.url);
const root = new URL("../", coral);

/** Fires `changed` when the app's data changes, and `app` (with the app's details) when its name or icon does. */
export const events = new EventTarget();

let source: EventSource | undefined;

function connect(): void {
  if (source || typeof EventSource === "undefined") return;
  source = new EventSource(new URL("events", coral));
  source.addEventListener("reload", () => location.reload());
  source.addEventListener("changed", () => events.dispatchEvent(new Event("changed")));
  source.addEventListener("app", (event) => {
    const detail = parse(event);
    if (detail) events.dispatchEvent(new CustomEvent("app", { detail }));
  });
  // The app's server or its coral.json has a problem, or no longer has it.
  source.addEventListener("problem", (event) => {
    const p = parse(event) as { source?: string; message?: string } | null;
    if (p?.source && p.message) show(p.source === "app" ? `coral.json: ${p.message}` : `The app's server: ${p.message}`, p.source);
  });
  source.addEventListener("fixed", (event) => {
    const p = parse(event) as { source?: string } | null;
    const bar = document.getElementById("coral-problem");
    if (p?.source && bar?.dataset.source === p.source) bar.remove();
  });
}

function parse(event: Event): unknown {
  try {
    return JSON.parse((event as MessageEvent<string>).data);
  } catch {
    return null;
  }
}

/** Tell this page's own readers that the data changed, without waiting for the host to notice. */
export function changedHere(): void {
  events.dispatchEvent(new Event("changed"));
}

let reported = 0;

/** Show an error on the page and send it to the app's host. */
export function report(error: unknown): void {
  const message = error instanceof Error ? error.message || error.name : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  show(`This app hit an error: ${message}`, "page");
  if (reported++ >= 20) return;
  void fetch(new URL("problem", coral), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ message: message.slice(0, 2_000), stack: stack?.slice(0, 8_000), page: location.pathname.slice(root.pathname.length) || "/" }),
    keepalive: true,
  }).catch(() => {});
}

function show(message: string, from: string): void {
  if (!document.body) {
    addEventListener("DOMContentLoaded", () => show(message, from), { once: true });
    return;
  }
  let bar = document.getElementById("coral-problem");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "coral-problem";
    bar.setAttribute("role", "alert");
    Object.assign(bar.style, {
      position: "fixed", left: "12px", right: "12px", bottom: "12px", zIndex: "2147483647", display: "flex", gap: "10px", alignItems: "flex-start",
      padding: "10px 12px", borderRadius: "8px", background: "#2a1214", border: "1px solid #5c2328", color: "#ffd9d6",
      font: "12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace", boxShadow: "0 6px 24px rgba(0,0,0,.4)", whiteSpace: "pre-wrap",
    });
    const text = document.createElement("span");
    text.style.flex = "1";
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", "Dismiss");
    Object.assign(close.style, { background: "none", border: "0", color: "inherit", font: "16px/1 sans-serif", cursor: "pointer" });
    close.addEventListener("click", () => bar?.remove());
    bar.append(text, close);
    document.body.append(bar);
  }
  bar.dataset.source = from;
  bar.firstElementChild!.textContent = message;
}

addEventListener(
  "error",
  (event) => {
    if (event instanceof ErrorEvent) return report(event.error ?? event.message);
    // A script or style sheet that failed to load says so only on its own element.
    const el = event.target as HTMLScriptElement | HTMLLinkElement | null;
    const address = el instanceof HTMLScriptElement ? el.src : el instanceof HTMLLinkElement && el.rel === "stylesheet" ? el.href : "";
    if (address) report(new Error(`Could not load ${address.startsWith(root.href) ? address.slice(root.href.length) : address}`));
  },
  true,
);
addEventListener("unhandledrejection", (event) => report((event as PromiseRejectionEvent).reason));
connect();
