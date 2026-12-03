/** Posts: what agents made for the person. A row here is also how For you shows a post. */
import { useEffect, useState } from "react";
import { ProjectBadge, Chip, cx, timeAgo, useKeys } from "@hraness/coral/ui";
import { api, MarkdownSnippet, RowActions, addressOf, encodePath, highlight, hostOf, opensInPanel, openPostAt, plural, size, typing, useRead, useSelection, useShell, words, type Post } from "./lib.tsx";

function ShareHistory({ post }: { post: Post }) {
  const { data, error } = useRead<{ shares: { id: string; at: string; who: string; place: string | null; why: string | null; whyHtml?: string }[] }>(
    `api/post?thread=${encodeURIComponent(post.thread)}&shares=1`, [post.thread, post.shares]
  );
  if (error || !data) return <p className="sightings-status">{error ?? "Loading shares…"}</p>;
  const more = (post.shares ?? 0) - data.shares.length;
  return <ol className="sightings">
    {data.shares.map((share) => <li key={share.id}>
      <div className="s-meta">
        <span>{share.who} shared it</span>
        <time dateTime={share.at} title={new Date(share.at).toLocaleString()}>{timeAgo(share.at)}</time>
        {share.place && <ProjectBadge name={share.place} />}
      </div>
      {share.why && <MarkdownSnippet className="s-context" html={share.whyHtml}>{share.why}</MarkdownSnippet>}
    </li>)}
    {more > 0 && <li className="sightings-status">{plural(more, "earlier share")}</li>}
  </ol>;
}

function availability(post: Post): string | null {
  const origin = post.deviceName || "the original device";
  if (post.kind === "page" && post.elsewhere && !post.url) return `Live on ${origin}`;
  if (post.kind !== "file" || post.filesHere) return null;
  if (post.fileAvailability === "onPeer") return "Available on a paired device";
  if (post.fileAvailability === "pending") {
    return post.receivedBytes ? `Syncing · ${size(post.receivedBytes)} of ${size(post.bytes)}` : "Waiting to sync";
  }
  return "Files unavailable";
}

/** Each available file opens in its post's viewer. */
function Files({ post, onOpen }: { post: Post; onOpen(): void }) {
  const shown = post.files.slice(0, 50);
  const at = (path: string) => post.filesAt + encodePath(path);
  return (
    <ul className="files">
      {shown.map((f) => (
        <li key={f.path}>
          {post.filesAt ? (
            <a
              className="path"
              href={at(f.path)}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                // In OH the file opens in the post's tab, beside the session.
                if (opensInPanel(post)) {
                  e.preventDefault();
                  openPostAt(post, at(f.path));
                }
                onOpen();
              }}
              onAuxClick={onOpen}
            >
              {f.path}
            </a>
          ) : (
            <span className="path">{f.path}</span>
          )}
          <span className="size">{size(f.bytes)}</span>
          {post.entry === f.path && post.files.length > 1 && <span className="size">opens first</span>}
        </li>
      ))}
      {post.files.length > shown.length && <li className="sightings-status">and {post.files.length - shown.length} more</li>}
    </ul>
  );
}

export function PostRow({ post, selected, expanded, dot, terms = [], onSelect, onToggle, onOpen, onPin, onArchive }: {
  post: Post; selected: boolean; expanded: boolean; dot?: boolean; terms?: string[];
  onSelect(): void; onToggle(): void; onPin(): void; onArchive(): void;
  /** Opened by its link, which the browser opens, or by the Open button, which opens it here. */
  onOpen(here: boolean): void;
}) {
  const where = post.url ? hostOf(post.url) : (post.place ?? post.deviceName ?? "Board");
  const state = availability(post);
  const canFetch = post.fileAvailability === "pending" || post.fileAvailability === "onPeer";
  const pendingLink = canFetch && opensInPanel(post) ? post.link : null;
  const showDetails = () => {
    if (!expanded && canFetch) {
      void api(`api/post?thread=${encodeURIComponent(post.thread)}`).catch(() => {});
    }
    onToggle();
  };
  const to = addressOf(post) ?? pendingLink;
  const project = post.scope ?? post.place;
  const shares = post.shares ?? 0;
  const repeated = shares > 1;
  return (
    <li className={cx("row", selected && "is-selected", expanded && "is-expanded", post.archived && "is-archived")} onMouseDown={onSelect} aria-selected={selected}>
      <div className="row-main">
        <div className="row-title-line">
          <div className="row-title">
            {dot && <span className="dot" title="New since you last looked" />}
            {to ? (
              <a
                href={opensInPanel(post) ? post.link ?? to : to}
                target="_blank"
                rel="noopener noreferrer"
                title={post.url ?? undefined}
                onClick={(e) => {
                  // OH opens the clicked post in a tab beside the session.
                  if (opensInPanel(post)) {
                    e.preventDefault();
                    onOpen(true);
                  } else onOpen(false);
                }}
                onAuxClick={() => onOpen(false)}
              >
                {highlight(post.title, terms)}
              </a>
            ) : post.kind === "file" ? (
              <button type="button" className="title-button" onClick={showDetails}>
                {highlight(post.title, terms)}
              </button>
            ) : highlight(post.title, terms)}
          </div>
          {project && <ProjectBadge name={project} label={post.place ?? undefined} />}
        </div>
        {post.why && <MarkdownSnippet className="why" html={post.whyHtml}>{highlight(post.why, terms)}</MarkdownSnippet>}
        <div className="row-meta">
          <span className="who">{post.who}</span>
          <time title={new Date(post.at).toLocaleString()}>{timeAgo(post.at)}</time>
          {post.sessionTitle && <span className="session" title={post.sessionTitle}>{post.sessionTitle}</span>}
          {post.kind === "file" && <span>{plural(post.files.length, "file")}, {size(post.bytes)}</span>}
          {post.url && post.kind === "link" && <span className="host">{where}</span>}
          {post.elsewhere && post.deviceName && <span className="device-name">{post.deviceName}</span>}
          {state && <span className="sync-state">{state}</span>}
          {repeated ? <span>{plural(shares, "share")}</span> : post.versions > 1 && <span>version {post.versions}</span>}
          {post.pinned && <span className="pinned">pinned</span>}
        </div>
        {expanded && post.kind === "file" && <Files post={post} onOpen={() => onOpen(false)} />}
        {expanded && repeated && <ShareHistory post={post} />}
      </div>
      <RowActions name={post.title}>
        {to && (
          <button type="button" className="c-button" onClick={() => onOpen(true)}>
            Open
          </button>
        )}
        {/* A post of one file opens on it; Files is for a folder, and for files no longer here. */}
        {post.kind === "file" && (post.files.length > 1 || !to) && (
          <button type="button" className="c-button" onClick={showDetails}>
            {expanded ? "Less" : "Files"}
          </button>
        )}
        {repeated && <button type="button" className="c-button" onClick={onToggle}>
          {expanded ? "Hide shares" : "Share history"}
        </button>}
        <button type="button" className="c-button" onClick={onPin}>
          {post.pinned ? "Unpin" : "Pin"}
        </button>
        <button type="button" className="c-button" onClick={onArchive}>
          {post.archived ? "Unarchive" : "Archive"}
        </button>
      </RowActions>
    </li>
  );
}

/** Open, pin and archive, each told to the server and undoable. */
export function usePostActions(reload: () => void) {
  const shell = useShell();
  const mark = (post: Post, field: "archived" | "pinned" | "opened", value: boolean) =>
    shell.write<{ recorded: boolean; post: Post }>("api/posts/mark", { thread: post.thread, field, value }, { keepalive: field === "opened" });
  const flip = async (post: Post, field: "archived" | "pinned", done: [string, string]) => {
    const value = !post[field];
    try {
      await mark(post, field, value);
      reload();
      shell.toast(value ? done[0] : done[1], () => void mark(post, field, !value).then(reload, (e) => shell.toast((e as Error).message)));
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };
  return {
    /** The person opened it: by its link, or with the Open button or o, which open it here. */
    opened(post: Post, openHere: boolean) {
      const to = addressOf(post);
      if (openHere) {
        if (!to) {
          if (post.fileAvailability === "pending" || post.fileAvailability === "onPeer") {
            if (opensInPanel(post) && post.link) return openPostAt(post, post.link);
            void api(`api/post?thread=${encodeURIComponent(post.thread)}`).catch(() => {});
          }
          return shell.toast(availability(post) ?? "This post has no page to open.");
        }
        openPostAt(post, to);
      }
      void mark(post, "opened", true).then(reload, () => {});
    },
    archive: (post: Post) => flip(post, "archived", ["Archived", "Back in Posts"]),
    pin: (post: Post) => flip(post, "pinned", ["Pinned to the top of Posts", "Unpinned"]),
  };
}

const KINDS: { id: string; label: string }[] = [
  { id: "", label: "All" },
  { id: "link", label: "Links" },
  { id: "page", label: "Pages" },
  { id: "file", label: "Files" },
];

export function PostsView({ tick, query, first }: { tick: number; query: string; first: number }) {
  const shell = useShell();
  const [kind, setKind] = useState("");
  const [archived, setArchived] = useState(false);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (kind) params.set("kind", kind);
  if (archived) params.set("archived", "1");
  const { data, error, reload } = useRead<{ posts: Post[]; total: number }>(`api/posts?${params}`, [tick]);
  const posts = data?.posts ?? [];
  const { selected, select, move, after } = useSelection(posts.map((p) => p.thread), first);
  const [expanded, setExpanded] = useState<string | null>(null);
  const actions = usePostActions(reload);
  const current = posts.find((p) => p.thread === selected);
  const terms = words(query);

  useEffect(() => shell.reading(expanded !== null), [expanded]);
  useEffect(() => {
    if (data) shell.status(query ? `${plural(data.total, "post")} match` : `${plural(data.total, archived ? "archived post" : "post")}`);
  }, [data]);

  const archive = (post: Post) => {
    select(after(post.thread));
    void actions.archive(post);
  };
  useKeys({
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    Enter: () => current?.kind === "file" && setExpanded((e) => (e === current.thread ? null : current.thread)),
    o: () => current && actions.opened(current, true),
    e: () => current && archive(current),
    p: () => current && void actions.pin(current),
    Escape: (event) => {
      if (typing(event)) return;
      if (expanded) setExpanded(null);
      else select(null);
    },
  });

  return (
    <>
      <div className="subbar">
        {KINDS.map((k) => (
          <Chip key={k.id} active={kind === k.id} onClick={() => setKind(k.id)}>
            {k.label}
          </Chip>
        ))}
        <span className="spacer" />
        <Chip active={archived} onClick={() => setArchived((a) => !a)} title="Open or restore archived posts.">
          Archived
        </Chip>
      </div>
      {error && <p className="banner">{error}</p>}
      {data && posts.length === 0 && (
        <div className="empty">
          {query
            ? `No posts match “${query}”.`
            : archived
              ? "Nothing archived."
              : "Pages, files and links your agents post will appear here."}
        </div>
      )}
      <ol className="rows">
        {posts.map((p) => (
          <PostRow
            key={p.thread}
            post={p}
            terms={terms}
            selected={p.thread === selected}
            expanded={p.thread === expanded}
            onSelect={() => select(p.thread)}
            onToggle={() => setExpanded((e) => (e === p.thread ? null : p.thread))}
            onOpen={(here) => actions.opened(p, here)}
            onPin={() => void actions.pin(p)}
            onArchive={() => archive(p)}
          />
        ))}
      </ol>
      {data && data.total > posts.length && <p className="more-note">Showing the newest {posts.length}. Search to find the rest.</p>}
    </>
  );
}
