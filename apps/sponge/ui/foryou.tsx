/**
 * For you, where the page opens: what agents posted for the person, links the person sent or saved
 * and has not opened, and links agents keep sending (src/foryou.ts has the rules).
 *
 * Looking at it is what makes posts old: while it is on screen, the page tells the server the
 * newest post it showed, which clears OH's count. Posts that were new when the person arrived keep
 * their dot until the page is hidden or the person goes to another tab.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Avatar, cx, timeAgo, useKeys } from "@hraness/coral/ui";
import type { ForYou, ForYouLink, Section as Listed } from "../src/foryou.ts";
import { PostRow, usePostActions } from "./posts.tsx";
import { openLink, plural, typing, useRead, useSelection, useShell, type Post, type Tab } from "./lib.tsx";

type Data = Omit<ForYou, "posted"> & { posted: Listed<Post> };

function Section({ title, aside, more, moreIn, empty, children, onMore }: {
  title: string; aside?: string; more: number; moreIn: string; empty: string; children: ReactNode[]; onMore(): void;
}) {
  return (
    <section className="section">
      <h2>
        {title}
        {aside && <span className="aside">{aside}</span>}
      </h2>
      {children.length ? <ol className="rows">{children}</ol> : <p className="section-empty">{empty}</p>}
      {more > 0 && (
        <button type="button" className="linkish more" onClick={onMore}>
          {plural(more, "more")} in {moreIn}
        </button>
      )}
    </section>
  );
}

function LinkRow({ link, selected, onSelect, onOpen, onArchive }: { link: ForYouLink; selected: boolean; onSelect(): void; onOpen(): void; onArchive(): void }) {
  return (
    <li className={cx("row", selected && "is-selected")} onMouseDown={onSelect} aria-selected={selected}>
      <Avatar text={link.host} />
      <div className="row-main">
        <div className="row-title">
          <a href={link.url} target="_blank" rel="noopener noreferrer" title={link.url} onClick={onOpen} onAuxClick={onOpen}>
            {link.title || link.url}
          </a>
        </div>
        <div className="row-meta">
          <span className="host">{link.host}</span>
          {link.sessions ? (
            <span>
              <span className="who who--agent">Agents</span> sent it in {link.sessions} sessions, last <time title={new Date(link.at).toLocaleString()}>{timeAgo(link.at)}</time>
            </span>
          ) : (
            <span>
              <span className="who who--human">You</span> {link.saved ? "saved" : "sent"} it <time title={new Date(link.at).toLocaleString()}>{timeAgo(link.at)}</time>
            </span>
          )}
          {link.sessionTitle && <span className="session">in “{link.sessionTitle}”</span>}
        </div>
        {link.note && <p className="note">{link.note}</p>}
      </div>
      <div className="row-actions">
        <button type="button" className="c-button" onClick={onArchive}>
          Archive
        </button>
      </div>
    </li>
  );
}

/**
 * `fresh` holds the posts that were new during this visit. The page keeps it, so a search that
 * passes through Links leaves the dots in place; it empties when the page is hidden or the person
 * picks another tab.
 */
export function ForYouView({ tick, session, first, fresh, onCount }: {
  tick: number; session: string | null; first: number; fresh: Set<string>; onCount(count: number): void;
}) {
  const shell = useShell();
  const { data, error, reload } = useRead<Data>(`api/foryou${session ? `?session=${encodeURIComponent(session)}` : ""}`, [tick]);
  const [expanded, setExpanded] = useState<string | null>(null);
  const actions = usePostActions(reload);
  /** The last time told to the server, sent once: a post dated ahead of the server's clock stays newer than what it keeps. */
  const told = useRef<string | null>(null);

  useMemo(() => {
    for (const p of data?.posted.items ?? []) if (p.new) fresh.add(p.thread);
  }, [data]);
  // The person is looking at For you: what it shows now has been seen.
  useEffect(() => {
    if (!data) return;
    onCount(data.new);
    if (document.visibilityState === "visible" && data.newest && (!data.seen || data.newest > data.seen) && told.current !== data.newest) {
      told.current = data.newest;
      void shell.write("api/seen", { through: data.newest }).catch(() => {});
    }
    const waiting = data.posted.items.filter((p) => fresh.has(p.thread)).length;
    shell.status(waiting ? `${plural(waiting, "new post")} since you last looked` : "Nothing new since you last looked");
  }, [data]);
  useEffect(() => shell.reading(expanded !== null), [expanded]);

  const posts = data?.posted.items ?? [];
  const mine = data?.fromYou.items ?? [];
  const coming = data?.comingUp.items ?? [];
  const ids = [...posts.map((p) => `post:${p.thread}`), ...mine.map((l) => `link:${l.key}`), ...coming.map((l) => `link:${l.key}`)];
  const { selected, select, move, after } = useSelection(ids, first);

  const openPost = (post: Post, here: boolean) => {
    fresh.delete(post.thread);
    actions.opened(post, here);
  };
  const archivePost = (post: Post) => {
    select(after(`post:${post.thread}`));
    void actions.archive(post);
  };
  // Opening a link from here takes it off For you; Links still has it.
  const openLinkRow = (link: ForYouLink, here: boolean) => {
    if (here) openLink(link.url);
    void shell.write("api/opened", { key: link.key }, { keepalive: true }).then(reload, () => {});
  };
  const archiveLink = async (link: ForYouLink) => {
    select(after(`link:${link.key}`));
    const mark = (value: boolean) => shell.write("api/mark", { key: link.key, field: "archived", value });
    try {
      await mark(true);
      reload();
      shell.toast("Archived. Search still finds it.", () => void mark(false).then(reload, (e) => shell.toast((e as Error).message)));
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };

  const currentPost = selected?.startsWith("post:") ? posts.find((p) => `post:${p.thread}` === selected) : undefined;
  const currentLink = selected?.startsWith("link:") ? [...mine, ...coming].find((l) => `link:${l.key}` === selected) : undefined;
  useKeys({
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    Enter: () => currentPost?.kind === "file" && setExpanded((e) => (e === currentPost.thread ? null : currentPost.thread)),
    o: () => {
      if (currentPost) openPost(currentPost, true);
      else if (currentLink) openLinkRow(currentLink, true);
    },
    e: () => {
      if (currentPost) archivePost(currentPost);
      else if (currentLink) void archiveLink(currentLink);
    },
    p: () => currentPost && void actions.pin(currentPost),
    Escape: (event) => {
      if (typing(event)) return;
      if (expanded) setExpanded(null);
      else select(null);
    },
  });

  const newHere = posts.filter((p) => fresh.has(p.thread)).length;
  const go = (tab: Tab) => () => shell.go(tab);
  return (
    <div className="foryou">
      {error && <p className="banner">{error}</p>}
      {data && (
        <>
          <Section
            title="Posted to you"
            aside={newHere ? `${newHere} new` : undefined}
            more={data.posted.more}
            moreIn="Posts"
            onMore={go("posts")}
            empty="Nothing in the last 14 days. When an agent makes something for you, a page, a report or a link, it shows up here."
          >
            {posts.map((p) => (
              <PostRow
                key={p.thread}
                post={p}
                dot={fresh.has(p.thread)}
                selected={`post:${p.thread}` === selected}
                expanded={p.thread === expanded}
                onSelect={() => select(`post:${p.thread}`)}
                onToggle={() => setExpanded((e) => (e === p.thread ? null : p.thread))}
                onOpen={(here) => openPost(p, here)}
                onPin={() => void actions.pin(p)}
                onArchive={() => archivePost(p)}
              />
            ))}
          </Section>
          <Section
            title="From you"
            more={data.fromYou.more}
            moreIn="Links"
            onMore={go("links")}
            empty="Links you send or save in any session wait here for 30 days, until you open them."
          >
            {mine.map((l) => (
              <LinkRow
                key={l.key}
                link={l}
                selected={`link:${l.key}` === selected}
                onSelect={() => select(`link:${l.key}`)}
                onOpen={() => openLinkRow(l, false)}
                onArchive={() => void archiveLink(l)}
              />
            ))}
          </Section>
          <Section
            title="Keeps coming up"
            more={data.comingUp.more}
            moreIn="Links"
            onMore={go("links")}
            empty="Links agents send you in three or more sessions within two weeks show up here."
          >
            {coming.map((l) => (
              <LinkRow
                key={l.key}
                link={l}
                selected={`link:${l.key}` === selected}
                onSelect={() => select(`link:${l.key}`)}
                onOpen={() => openLinkRow(l, false)}
                onArchive={() => void archiveLink(l)}
              />
            ))}
          </Section>
        </>
      )}
    </div>
  );
}
