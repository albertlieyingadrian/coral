import { StrictMode, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Avatar, Chip, Kbd, SearchField, cx, timeAgo, useKeys } from "@hraness/coral/ui";
import "@hraness/coral/ui/tokens.css";
import "./app.css";
import type { Hit as ServerHit, View } from "../src/search.ts";
import type { Relation, Sighting } from "../src/types.ts";

type Best = NonNullable<ServerHit["best"]> & { who: string };
type Hit = Omit<ServerHit, "best"> & { best?: Best };
interface Data {
  hits: Hit[];
  counts: Record<View, number>;
  device: { id: string; name: string };
}
type SightingRow = Sighting & { who: string; sessionTitle: string | null };

const VIEWS: { id: View; label: string; title: string }[] = [
  { id: "reading", label: "Reading list", title: "Links you sent or saved, and links agents sent you, without your own PRs, CI and previews" },
  { id: "visited", label: "Opened by agents", title: "Pages agents opened while they worked" },
  { id: "work", label: "Work", title: "Your own PRs, CI runs, previews, dashboards and local servers" },
  { id: "saved", label: "Saved", title: "Links someone saved on purpose" },
  { id: "all", label: "Everything", title: "Every link from every session" },
  { id: "archived", label: "Archived", title: "Links taken off the list. Search still finds them." },
];

const PEOPLE = [
  { id: "", label: "Anyone" },
  { id: "human", label: "You" },
  { id: "agent", label: "Agents" },
  { id: "automation", label: "Automations" },
];

const KINDS = [
  { id: "", label: "Any kind", kinds: "" },
  { id: "read", label: "Articles and posts", kinds: "web,post,discussion" },
  { id: "docs", label: "Docs", kinds: "docs" },
  { id: "papers", label: "Papers", kinds: "paper" },
  { id: "code", label: "Repos and code", kinds: "repo,code,package,release,commit,github" },
  { id: "gh", label: "PRs and issues", kinds: "pr,issue" },
  { id: "video", label: "Video", kinds: "video" },
];

const VERB: Record<Relation, string> = { sent: "sent", visited: "opened", mentioned: "mentioned", saved: "saved" };

const EMPTY: Record<View, string> = {
  reading: "Nothing here yet. Send a link in any session, or paste one above and press Return to save it.",
  visited: "Agents have not opened any pages yet.",
  work: "No work links yet.",
  saved: "Nothing saved yet. Paste a link above and press Return.",
  all: "No links yet.",
  archived: "Nothing archived.",
};

async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; keepalive?: boolean } = {}): Promise<T> {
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

export function looksLikeUrl(text: string): boolean {
  const t = text.trim();
  return /^https?:\/\/\S+$/i.test(t) || /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:\/\S*)?$/i.test(t);
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1);
}

function highlight(text: string, terms: string[]): ReactNode {
  if (!terms.length) return text;
  const re = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  return text.split(re).map((part, i) => (i % 2 ? <mark key={i}>{part}</mark> : part));
}

function shortProject(path: string | undefined): string | undefined {
  return path?.split("/").filter(Boolean).slice(-2).join("/");
}

function openLink(url: string) {
  window.open(url, "_blank", "noopener,noreferrer");
}

function Sightings({ linkKey }: { linkKey: string }) {
  const [rows, setRows] = useState<SightingRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    api<{ sightings: SightingRow[] }>(`api/link?key=${encodeURIComponent(linkKey)}`, { signal: controller.signal })
      .then((d) => setRows(d.sightings))
      .catch((e) => !controller.signal.aborted && setError(e.message));
    return () => controller.abort();
  }, [linkKey]);
  if (error) return <p className="sightings-status">{error}</p>;
  if (!rows) return <p className="sightings-status">Loading…</p>;
  return (
    <ol className="sightings">
      {rows.slice(0, 40).map((s) => (
        <li key={s.id}>
          <div className="s-meta">
            <span className={`who who--${s.by.kind}`}>{s.who}</span>
            <span>
              {VERB[s.relation]} it <time title={new Date(s.at).toLocaleString()}>{timeAgo(s.at)}</time>
            </span>
            {s.sessionTitle && <span className="session">in “{s.sessionTitle}”</span>}
            {s.project && <span className="project">{shortProject(s.project)}</span>}
          </div>
          {s.note && <p className="note">{s.note}</p>}
          {s.context && <p className="s-context">{s.context}</p>}
        </li>
      ))}
      {rows.length > 40 && <li className="sightings-status">and {rows.length - 40} more</li>}
    </ol>
  );
}

function Row({ hit, selected, expanded, terms, onSelect, onToggle, onArchive, onOpen }: {
  hit: Hit; selected: boolean; expanded: boolean; terms: string[];
  onSelect(): void; onToggle(): void; onArchive(): void; onOpen(): void;
}) {
  const l = hit.link;
  const best = hit.best;
  const others = hit.authors.filter((a) => a.name !== best?.who).slice(0, 3);
  return (
    <li className={cx("row", selected && "is-selected", expanded && "is-expanded", !!l.archived && "is-archived")} onMouseDown={onSelect} onDoubleClick={onToggle} aria-selected={selected}>
      <Avatar text={l.host} />
      <div className="row-main">
        <div className="row-title">
          <a href={l.url} target="_blank" rel="noopener noreferrer" title={l.url} onClick={onOpen} onAuxClick={onOpen}>
            {highlight(hit.title, terms)}
          </a>
        </div>
        <div className="row-meta">
          <span className="host">{l.host}</span>
          <span>{l.own ? `${l.kind}, yours` : l.kind}</span>
          {best && (
            <span>
              <span className={`who who--${best.by.kind}`}>{best.who}</span> {VERB[best.relation]} it{" "}
              <time title={new Date(best.at).toLocaleString()}>{timeAgo(best.at)}</time>
            </span>
          )}
          {best?.sessionTitle && <span className="session">in “{best.sessionTitle}”</span>}
          {l.sessions > 1 && <span>{l.sessions} sessions</span>}
        </div>
        {best?.note && <p className="note">{best.note}</p>}
        {best?.context && best.context !== best.note && <p className="context">{highlight(best.context, terms)}</p>}
        {others.length > 0 && (
          <div className="authors">
            {others.map((a) => (
              <Chip key={a.name} tone={a.kind}>
                {a.name}
                {a.count > 1 ? ` ×${a.count}` : ""}
              </Chip>
            ))}
          </div>
        )}
        {expanded && <Sightings linkKey={l.key} />}
      </div>
      <div className="row-actions">
        <button type="button" className="c-button" onClick={onToggle}>
          {expanded ? "Less" : "Where"}
        </button>
        <button type="button" className="c-button" onClick={onArchive}>
          {l.archived ? "Unarchive" : "Archive"}
        </button>
      </div>
    </li>
  );
}

function App() {
  const [view, setView] = useState<View>("reading");
  const [by, setBy] = useState("");
  const [kind, setKind] = useState("");
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  /** The store changed while the person was reading further down; shown as a button. */
  const [newer, setNewer] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const readingRef = useRef(false);
  readingRef.current = expanded !== null;
  useEffect(() => setNewer(false), [tick]);
  const viewBeforeSearch = useRef<View | null>(null);
  const lastSearch = useRef<{ sig: string; id: string } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLOListElement>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), 140);
    return () => clearTimeout(t);
  }, [text]);

  // Searching looks through everything, like a mail search; clearing it goes back to the list you were on.
  useEffect(() => {
    if (query && viewBeforeSearch.current === null) {
      viewBeforeSearch.current = view;
      setView("all");
    } else if (!query && viewBeforeSearch.current !== null) {
      setView(viewBeforeSearch.current);
      viewBeforeSearch.current = null;
    }
  }, [query]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ view, limit: "80" });
    if (query) params.set("q", query);
    if (by) params.set("by", by);
    const kinds = KINDS.find((k) => k.id === kind)?.kinds;
    if (kinds) params.set("kind", kinds);
    api<Data>(`api/links?${params}`, { signal: controller.signal })
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => !controller.signal.aborted && setError(e.message));
    return () => controller.abort();
  }, [view, by, kind, query, tick]);

  useEffect(() => {
    setExpanded(null);
    setSelectedKey(null);
  }, [view, by, kind, query]);

  // Read again when the store changes, while the page is visible: the server says when, over a
  // stream of events, and showing the page again reads what changed while it was hidden. While
  // the list is scrolled down or a row is open, new links wait behind a button instead of moving
  // the rows being read.
  useEffect(() => {
    let source: EventSource | null = null;
    const refresh = () => {
      setNewer(false);
      setTick((n) => n + 1);
    };
    const changed = () => {
      if ((mainRef.current?.scrollTop ?? 0) > 40 || readingRef.current) setNewer(true);
      else refresh();
    };
    const connect = () => {
      if (source) return;
      const opened = new EventSource("api/events");
      let first = true;
      opened.addEventListener("change", (event) => {
        try {
          if (JSON.parse((event as MessageEvent<string>).data).links) changed();
        } catch {
          // not a change this page knows
        }
      });
      // The stream dropped and came back (the server restarted, or the Mac slept): read what was missed.
      opened.addEventListener("open", () => {
        if (!first) changed();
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
      changed();
      connect();
    };
    if (document.visibilityState === "visible") connect();
    document.addEventListener("visibilitychange", visibility);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      disconnect();
    };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2200);
    return () => clearTimeout(t);
  }, [toast]);

  const hits = data?.hits ?? [];
  const index = Math.max(0, hits.findIndex((h) => h.link.key === selectedKey));
  const current = selectedKey ? hits.find((h) => h.link.key === selectedKey) : undefined;
  const terms = useMemo(() => words(query), [query]);

  useEffect(() => {
    listRef.current?.querySelector(".is-selected")?.scrollIntoView({ block: "nearest" });
  }, [selectedKey]);

  const move = (step: number) => {
    if (!hits.length) return;
    const next = selectedKey === null ? (step > 0 ? 0 : hits.length - 1) : Math.min(hits.length - 1, Math.max(0, index + step));
    setSelectedKey(hits[next]!.link.key);
  };
  const toggle = (key: string) => setExpanded((e) => (e === key ? null : key));
  // Tell Sponge a result was opened, so a search that led somewhere counts as a find. Opening
  // several results from one search sends the id the first one got back.
  const opened = (hit: Hit) => {
    const shown = hits.map((h) => h.link.key);
    const filters = { view, by: by || undefined, kinds: KINDS.find((k) => k.id === kind)?.kinds.split(",").filter(Boolean) };
    const sig = JSON.stringify([query, filters, shown]);
    const search = lastSearch.current?.sig === sig ? lastSearch.current.id : undefined;
    api<{ search: string | null }>("api/opened", { method: "POST", body: { key: hit.link.key, query, filters, shown, search }, keepalive: true })
      .then((r) => {
        if (r.search) lastSearch.current = { sig, id: r.search };
      })
      .catch(() => {});
  };
  const archive = async (hit: Hit) => {
    try {
      const value = !hit.link.archived;
      await api("api/mark", { method: "POST", body: { key: hit.link.key, field: "archived", value } });
      setToast(value ? "Archived. Search still finds it." : "Back on the list");
      setTick((n) => n + 1);
    } catch (e) {
      setToast((e as Error).message);
    }
  };
  const save = async () => {
    let url = text.trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try {
      await api("api/save", { method: "POST", body: { url } });
      setToast("Saved to your reading list");
      setText("");
      setQuery("");
      viewBeforeSearch.current = null;
      setView("reading");
      setTick((n) => n + 1);
    } catch (e) {
      setToast((e as Error).message);
    }
  };

  useKeys({
    "/": () => searchRef.current?.focus(),
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    Enter: () => current && toggle(current.link.key),
    o: () => {
      if (!current) return;
      opened(current);
      openLink(current.link.url);
    },
    e: () => current && archive(current),
    Escape: () => {
      if (document.activeElement === searchRef.current) {
        if (text) setText("");
        else searchRef.current?.blur();
      } else if (expanded) setExpanded(null);
      else setSelectedKey(null);
    },
  });

  const isUrl = looksLikeUrl(text);
  const counts = data?.counts;

  return (
    <div className="app">
      <header className="top">
        <div className="top-row">
          <div className="brand">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M6.5 9.5a3 3 0 0 0 4.2 0l2.3-2.3a3 3 0 0 0-4.2-4.2l-.8.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
              <path d="M9.5 6.5a3 3 0 0 0-4.2 0L3 8.8A3 3 0 0 0 7.2 13l.8-.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
            </svg>
            Sponge
          </div>
          <SearchField
            ref={searchRef}
            value={text}
            placeholder="Search every link from every session, or paste one to save it"
            aria-label="Search links"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && isUrl) {
                e.preventDefault();
                void save();
              } else if (e.key === "ArrowDown" || (e.key === "Enter" && !isUrl)) {
                e.preventDefault();
                searchRef.current?.blur();
                if (hits[0]) setSelectedKey(hits[0].link.key);
              }
            }}
          />
          {isUrl && (
            <button type="button" className="c-button c-button--primary" onClick={() => void save()}>
              Save link
            </button>
          )}
        </div>
        <div className="top-row second">
          <nav className="tabs" aria-label="Lists">
            {VIEWS.map((v) => (
              <button key={v.id} type="button" className={cx("tab", view === v.id && "is-active")} title={v.title} onClick={() => setView(v.id)}>
                {v.label}
                {!query && counts && <span className="count">{counts[v.id].toLocaleString()}</span>}
              </button>
            ))}
          </nav>
          <div className="filters">
            {PEOPLE.map((p) => (
              <Chip key={p.id} active={by === p.id} onClick={() => setBy(p.id)}>
                {p.label}
              </Chip>
            ))}
            <select className="c-select" value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind of link">
              {KINDS.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.label}
                </option>
              ))}
            </select>
          </div>
        </div>
      </header>
      <main
        ref={mainRef}
        onScroll={(e) => {
          if (newer && !expanded && e.currentTarget.scrollTop <= 40) {
            setNewer(false);
            setTick((n) => n + 1);
          }
        }}
      >
        {newer && (
          <button
            type="button"
            className="c-button newer"
            onClick={() => {
              mainRef.current?.scrollTo({ top: 0 });
              setExpanded(null);
              setNewer(false);
              setTick((n) => n + 1);
            }}
          >
            Show newer links
          </button>
        )}
        {error && <p className="banner">{error}</p>}
        {data && hits.length === 0 && (
          <div className="empty">
            {query ? (
              <>
                No links match “{query}”{view !== "all" && <> in this list. <button type="button" className="linkish" onClick={() => setView("all")}>Search everything</button></>}.
              </>
            ) : (
              EMPTY[view]
            )}
          </div>
        )}
        <ol className="rows" ref={listRef}>
          {hits.map((hit) => (
            <Row
              key={hit.link.key}
              hit={hit}
              terms={terms}
              selected={hit.link.key === selectedKey}
              expanded={hit.link.key === expanded}
              onSelect={() => setSelectedKey(hit.link.key)}
              onToggle={() => toggle(hit.link.key)}
              onArchive={() => void archive(hit)}
              onOpen={() => opened(hit)}
            />
          ))}
        </ol>
      </main>
      <footer className="bottom">
        <span>
          {query ? `${hits.length}${hits.length === 80 ? "+" : ""} results` : counts ? `${counts[view].toLocaleString()} links` : ""}
          {data && ` · every Claude Code and Codex session on ${data.device.name}`}
        </span>
        <span className="keys">
          <Kbd>/</Kbd> search <Kbd>j</Kbd>
          <Kbd>k</Kbd> move <Kbd>o</Kbd> open <Kbd>↵</Kbd> where <Kbd>e</Kbd> archive
        </span>
      </footer>
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
