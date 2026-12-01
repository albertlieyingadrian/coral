/**
 * Sponge's page: For you, Posts, Notes and Links, over one stream of changes.
 *
 * OH shows it beside a session and says which one: `?session=<OH session>` when it loads the page,
 * and `window.sponge.select(id)` when the person moves to another session. For you puts that
 * session's posts first, and a new note goes where it works. `?tab=` and `window.sponge.show(tab)`
 * pick the tab.
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Kbd, SearchField, cx, useKeys } from "@hraness/coral/ui";
import "@hraness/coral/ui/tokens.css";
import "./app.css";
import { ForYouView } from "./foryou.tsx";
import { LinksView } from "./links.tsx";
import { NotesView } from "./notes.tsx";
import { PostsView } from "./posts.tsx";
import { api, looksLikeUrl, ShellContext, useChanges, type Change, type Shell, type Tab } from "./lib.tsx";

const LINK_SEARCH = "Search every link from every session, or paste one to save it";

const TABS: { id: Tab; label: string; title: string; search: string; newer: string; keys: [string, string][] }[] = [
  {
    id: "foryou", label: "For you", title: "What agents made for you, and links waiting for you", search: LINK_SEARCH, newer: "Show what's new",
    keys: [["j k", "move"], ["o", "open"], ["e", "archive"], ["p", "pin"]],
  },
  {
    id: "posts", label: "Posts", title: "Everything agents posted for you", search: "Search posts", newer: "Show newer posts",
    keys: [["j k", "move"], ["o", "open"], ["e", "archive"], ["p", "pin"]],
  },
  {
    id: "notes", label: "Notes", title: "What your sessions read in their brief", search: "Search notes", newer: "Show newer notes",
    keys: [["n", "new note"], ["j k", "move"], ["e", "delete"], ["p", "pin"]],
  },
  {
    id: "links", label: "Links", title: "Every link from every session", search: LINK_SEARCH, newer: "Show newer links",
    keys: [["j k", "move"], ["o", "open"], ["↵", "where"], ["e", "archive"]],
  },
];

/** The page's own writes come back over the stream, posts at once and links within 5 seconds; those read again quietly. */
const QUIET_MS = 6_000;

/** Whether a change touches what a tab shows. */
const touches = (change: Change, tab: Tab) => (tab === "links" ? change.links : tab === "foryou" ? change.links || change.posts : change.posts);

declare global {
  interface Window {
    /** What OH calls on the page. */
    sponge?: { select(session: string | null): void; show(tab: Tab): void };
  }
}

const isTab = (t: string | null): t is Tab => TABS.some((x) => x.id === t);

function App() {
  const [tab, setTab] = useState<Tab>(() => {
    const t = new URLSearchParams(location.search).get("tab");
    return isTab(t) ? t : "foryou";
  });
  const [session, setSession] = useState<string | null>(() => new URLSearchParams(location.search).get("session") || null);
  const [text, setText] = useState("");
  const [query, setQuery] = useState("");
  /** Posts waiting for the person, for the For you tab. */
  const [count, setCount] = useState(0);
  const [tick, setTick] = useState(0);
  /** Something changed while the person was reading further down; shown as a button. */
  const [newer, setNewer] = useState(false);
  /** Bumped when the search field hands the keys to the list, which then starts at its first row. */
  const [first, setFirst] = useState(0);
  const [toast, setToast] = useState<{ text: string; undo?: () => void; at: number } | null>(null);
  const [status, setStatus] = useState("");
  const mainRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const reading = useRef(false);
  const lastWrite = useRef(0);
  const tabBeforeSearch = useRef<Tab | null>(null);
  const tabNow = useRef(tab);
  tabNow.current = tab;
  /** Posts new during this visit to For you, which keep their dot until the page is hidden or the person picks another tab. */
  const [fresh] = useState(() => new Set<string>());

  const refresh = () => {
    setNewer(false);
    setTick((n) => n + 1);
  };

  const shell = useMemo<Shell>(
    () => ({
      toast: (text, undo) => setToast({ text, undo, at: Date.now() }),
      async write<T>(path: string, body: unknown, options?: { keepalive?: boolean }): Promise<T> {
        lastWrite.current = Date.now();
        try {
          return await api<T>(path, { method: "POST", body, keepalive: options?.keepalive });
        } finally {
          lastWrite.current = Date.now();
        }
      },
      // Going to a tab on purpose ends a search, and the visit to For you.
      go(next) {
        if (next !== tabNow.current) fresh.clear();
        tabBeforeSearch.current = null;
        setText("");
        setQuery("");
        setTab(next);
      },
      reading(on) {
        reading.current = on;
      },
      status: setStatus,
    }),
    [],
  );

  useEffect(() => {
    window.sponge = { select: (id) => setSession(id || null), show: (t) => isTab(t) && shell.go(t) };
    const hidden = () => document.visibilityState !== "visible" && fresh.clear();
    document.addEventListener("visibilitychange", hidden);
    return () => {
      delete window.sponge;
      document.removeEventListener("visibilitychange", hidden);
    };
  }, []);

  // Keep the tab and session in the address, so reloading the page keeps them.
  useEffect(() => {
    const url = new URL(location.href);
    url.searchParams.set("tab", tab);
    if (session) url.searchParams.set("session", session);
    else url.searchParams.delete("session");
    history.replaceState(history.state, "", url);
  }, [tab, session]);

  useEffect(() => {
    setNewer(false);
    setStatus("");
    reading.current = false;
    mainRef.current?.scrollTo({ top: 0 });
  }, [tab]);

  useEffect(() => {
    document.title = count ? `(${count}) Sponge` : "Sponge";
  }, [count]);

  useEffect(() => {
    const t = setTimeout(() => setQuery(text.trim()), 140);
    return () => clearTimeout(t);
  }, [text]);

  // For you has no search of its own: typing there searches Links, and clearing the search comes back.
  useEffect(() => {
    if (query && tabNow.current === "foryou") {
      tabBeforeSearch.current = "foryou";
      setTab("links");
    } else if (!query && tabBeforeSearch.current) {
      setTab(tabBeforeSearch.current);
      tabBeforeSearch.current = null;
    }
  }, [query]);

  // Read again when what this tab shows changes. While the person reads further down or has a row
  // open, new items wait behind a button instead of moving the rows being read.
  useChanges((change) => {
    if (!touches(change, tabNow.current)) return;
    const busy = (mainRef.current?.scrollTop ?? 0) > 40 || reading.current;
    if (busy && Date.now() - lastWrite.current > QUIET_MS) setNewer(true);
    else refresh();
  }, setCount);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.undo ? 5000 : 2200);
    return () => clearTimeout(t);
  }, [toast]);

  const undo = () => {
    const take = toast?.undo;
    setToast(null);
    take?.();
  };

  const canSave = (tab === "foryou" || tab === "links") && looksLikeUrl(text);
  const save = async () => {
    let url = text.trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try {
      await shell.write("api/save", { url });
      shell.toast("Saved to your reading list");
      setText("");
      setQuery("");
      refresh();
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };

  useKeys({
    "/": () => searchRef.current?.focus(),
    "1": () => shell.go("foryou"),
    "2": () => shell.go("posts"),
    "3": () => shell.go("notes"),
    "4": () => shell.go("links"),
    z: () => toast?.undo && undo(),
    Escape: (event) => {
      if (event.target !== searchRef.current) return;
      if (text) {
        setText("");
        setQuery("");
      } else searchRef.current?.blur();
    },
  });

  const shown = TABS.find((t) => t.id === tab)!;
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
            placeholder={shown.search}
            aria-label={shown.search}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSave) {
                e.preventDefault();
                void save();
              } else if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                searchRef.current?.blur();
                setFirst((n) => n + 1);
              }
            }}
          />
          {canSave && (
            <button type="button" className="c-button c-button--primary" onClick={() => void save()}>
              Save link
            </button>
          )}
        </div>
        <nav className="tabs" aria-label="Sponge">
          {TABS.map((t, i) => (
            <button
              key={t.id}
              type="button"
              className={cx("tab", tab === t.id && "is-active")}
              title={`${t.title} (${i + 1})`}
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => shell.go(t.id)}
            >
              {t.label}
              {t.id === "foryou" && count > 0 && (
                <span className="badge" title={`${count} new`}>
                  {count}
                </span>
              )}
            </button>
          ))}
        </nav>
      </header>
      <main
        ref={mainRef}
        onScroll={(e) => {
          if (newer && !reading.current && e.currentTarget.scrollTop <= 40) refresh();
        }}
      >
        {newer && (
          <button
            type="button"
            className="c-button newer"
            onClick={() => {
              mainRef.current?.scrollTo({ top: 0 });
              refresh();
            }}
          >
            {shown.newer}
          </button>
        )}
        <ShellContext.Provider value={shell}>
          {tab === "foryou" && <ForYouView tick={tick} session={session} first={first} fresh={fresh} onCount={setCount} />}
          {tab === "posts" && <PostsView tick={tick} query={query} first={first} />}
          {tab === "notes" && <NotesView tick={tick} query={query} session={session} first={first} />}
          {tab === "links" && <LinksView tick={tick} query={query} first={first} />}
        </ShellContext.Provider>
      </main>
      <footer className="bottom">
        <span>{status}</span>
        <span className="keys">
          <Kbd>/</Kbd> search
          {shown.keys.map(([keys, what]) => (
            <span key={what}>
              {keys.split(" ").map((k) => (
                <Kbd key={k}>{k}</Kbd>
              ))}{" "}
              {what}
            </span>
          ))}
        </span>
      </footer>
      {toast && (
        <div className="toast" role="status">
          {toast.text}
          {toast.undo && (
            <button type="button" className="linkish" onClick={undo} title="z">
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
