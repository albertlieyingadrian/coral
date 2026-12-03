/** Links: every link from every session, in lists, with who sent or opened each one and where. */
import { useEffect, useMemo, useRef, useState } from "react";
import { ProjectBadge, Chip, cx, timeAgo, useKeys } from "@hraness/coral/ui";
import type { Hit as ServerHit, View } from "../src/search.ts";
import type { Relation, Sighting } from "../src/types.ts";
import { MarkdownSnippet, RowActions, api, highlight, openLink, plural, shortProject, typing, useRead, useSelection, useShell, words } from "./lib.tsx";

type DisplayContext = { who: string; noteHtml?: string; contextHtml?: string };
type Best = NonNullable<ServerHit["best"]> & DisplayContext;
type Hit = Omit<ServerHit, "best"> & { best?: Best };
interface Data {
  hits: Hit[];
  counts: Record<View, number>;
  device: { id: string; name: string };
}
type SightingRow = Sighting & DisplayContext & { sessionTitle: string | null };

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
            <span className="who">{s.who}</span>
            <span>
              {VERB[s.relation]} it <time title={new Date(s.at).toLocaleString()}>{timeAgo(s.at)}</time>
            </span>
            {s.sessionTitle && <span className="session">in “{s.sessionTitle}”</span>}
            {s.project && <ProjectBadge name={s.project} label={shortProject(s.project)} />}
          </div>
          {s.note && <MarkdownSnippet className="note" html={s.noteHtml}>{s.note}</MarkdownSnippet>}
          {s.context && <MarkdownSnippet className="s-context" html={s.contextHtml}>{s.context}</MarkdownSnippet>}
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
      <div className="row-main">
        <div className="row-title-line">
          <div className="row-title">
            <a href={l.url} target="_blank" rel="noopener noreferrer" title={l.url} onClick={onOpen} onAuxClick={onOpen}>
              {highlight(hit.title, terms)}
            </a>
          </div>
          {best?.project && <ProjectBadge name={best.project} />}
        </div>
        <div className="row-meta">
          <span className="host">{l.host}</span>
          <span>{l.own ? `${l.kind}, yours` : l.kind}</span>
          {best && (
            <span>
              <span className="who">{best.who}</span> {VERB[best.relation]} it{" "}
              <time title={new Date(best.at).toLocaleString()}>{timeAgo(best.at)}</time>
            </span>
          )}
          {best?.sessionTitle && <span className="session">in “{best.sessionTitle}”</span>}
          {l.sessions > 1 && <span>{l.sessions} sessions</span>}
        </div>
        {best?.note && <MarkdownSnippet className="note" html={best.noteHtml}>{best.note}</MarkdownSnippet>}
        {best?.context && best.context !== best.note && <MarkdownSnippet className="context" html={best.contextHtml}>{highlight(best.context, terms)}</MarkdownSnippet>}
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
      <RowActions name={l.title || l.url}>
        <button type="button" className="c-button" onClick={onToggle}>
          {expanded ? "Less" : "Where"}
        </button>
        <button type="button" className="c-button" onClick={onArchive}>
          {l.archived ? "Unarchive" : "Archive"}
        </button>
      </RowActions>
    </li>
  );
}

export function LinksView({ tick, query, first }: { tick: number; query: string; first: number }) {
  const shell = useShell();
  const [view, setView] = useState<View>("reading");
  const [by, setBy] = useState("");
  const [kind, setKind] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const viewBeforeSearch = useRef<View | null>(null);
  const lastSearch = useRef<{ sig: string; id: string } | null>(null);

  // Searching looks through everything, like a mail search; clearing it goes back to the list you were on.
  const searching = !!query;
  if (searching && viewBeforeSearch.current === null) {
    viewBeforeSearch.current = view;
    if (view !== "all") setView("all");
  } else if (!searching && viewBeforeSearch.current !== null) {
    const back = viewBeforeSearch.current;
    viewBeforeSearch.current = null;
    if (view !== back) setView(back);
  }

  const params = new URLSearchParams({ view, limit: "80" });
  if (query) params.set("q", query);
  if (by) params.set("by", by);
  const kinds = KINDS.find((k) => k.id === kind)?.kinds;
  if (kinds) params.set("kind", kinds);
  const { data, error, reload } = useRead<Data>(`api/links?${params}`, [tick]);
  const hits = data?.hits ?? [];
  const { selected, select, move, after } = useSelection(hits.map((h) => h.link.key), first);
  const current = hits.find((h) => h.link.key === selected);
  const terms = useMemo(() => words(query), [query]);

  useEffect(() => {
    setExpanded(null);
    select(null);
  }, [view, by, kind, query]);
  useEffect(() => shell.reading(expanded !== null), [expanded]);
  useEffect(() => {
    if (!data) return;
    const count = query ? (hits.length === 80 ? "80+ results" : plural(hits.length, "result")) : plural(data.counts[view], "link");
    shell.status(`${count} · every Claude Code and Codex session on ${data.device.name}`);
  }, [data]);

  const toggle = (key: string) => setExpanded((e) => (e === key ? null : key));
  // Tell Sponge a result was opened, so a search that led somewhere counts as a find. Opening
  // several results from one search sends the id the first one got back.
  const opened = (hit: Hit) => {
    const shown = hits.map((h) => h.link.key);
    const filters = { view, by: by || undefined, kinds: KINDS.find((k) => k.id === kind)?.kinds.split(",").filter(Boolean) };
    const sig = JSON.stringify([query, filters, shown]);
    const search = lastSearch.current?.sig === sig ? lastSearch.current.id : undefined;
    shell
      .write<{ search: string | null }>("api/opened", { key: hit.link.key, query, filters, shown, search }, { keepalive: true })
      .then((r) => {
        if (r.search) lastSearch.current = { sig, id: r.search };
      })
      .catch(() => {});
  };
  const archive = async (hit: Hit) => {
    const value = !hit.link.archived;
    const mark = (v: boolean) => shell.write("api/mark", { key: hit.link.key, field: "archived", value: v });
    if (value && view !== "all") select(after(hit.link.key));
    try {
      await mark(value);
      reload();
      shell.toast(value ? "Archived. Search still finds it." : "Back on the list", () => void mark(!value).then(reload, (e) => shell.toast((e as Error).message)));
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };

  useKeys({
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
    e: () => current && void archive(current),
    Escape: (event) => {
      if (typing(event)) return;
      if (expanded) setExpanded(null);
      else select(null);
    },
  });

  return (
    <>
      <div className="subbar">
        <nav className="views" aria-label="Lists">
          {VIEWS.map((v) => (
            <button key={v.id} type="button" className={cx("view", view === v.id && "is-active")} title={v.title} onClick={() => setView(v.id)}>
              {v.label}
              {!query && data && <span className="count">{data.counts[v.id].toLocaleString()}</span>}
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
      {error && <p className="banner">{error}</p>}
      {data && hits.length === 0 && (
        <div className="empty">
          {query ? (
            <>
              No links match “{query}”
              {view !== "all" && (
                <>
                  {" "}
                  in this list.{" "}
                  <button type="button" className="linkish" onClick={() => setView("all")}>
                    Search everything
                  </button>
                </>
              )}
              .
            </>
          ) : (
            EMPTY[view]
          )}
        </div>
      )}
      <ol className="rows">
        {hits.map((hit) => (
          <Row
            key={hit.link.key}
            hit={hit}
            terms={terms}
            selected={hit.link.key === selected}
            expanded={hit.link.key === expanded}
            onSelect={() => select(hit.link.key)}
            onToggle={() => toggle(hit.link.key)}
            onArchive={() => void archive(hit)}
            onOpen={() => opened(hit)}
          />
        ))}
      </ol>
    </>
  );
}
