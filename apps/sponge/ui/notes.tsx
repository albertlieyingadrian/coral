/**
 * Notes: what sessions should know, from the person and from agents. A note is for one repository
 * or for all sessions, and sessions read it in their brief. Deleting one archives it,
 * so it can be undone. Notes leave 90 days after they were last written and deleted ones after 30,
 * unless pinned; a note in its last two weeks says so.
 */
import { useEffect, useRef, useState } from "react";
import { ProjectBadge, Chip, cx, timeAgo, useKeys } from "@hraness/coral/ui";
import { MarkdownSnippet, RowActions, highlight, plural, typing, useRead, useSelection, useShell, words, type Post } from "./lib.tsx";

interface Place {
  scope: string;
  place: string;
}

interface Data {
  notes: Post[];
  total: number;
  places: Place[];
  /** Where the selected OH session works, when Board knows. */
  current: string | null;
  /** Days a note stays unless pinned, and days a deleted one stays before it leaves. */
  keep: { notes?: number; deleted?: number };
}

const DAY = 864e5;

/** Said of a note in its last two weeks: notes leave unless pinned, and pinning keeps one. */
function leaving(note: Post, days: number | undefined): string | null {
  if (note.pinned || note.archived || !days) return null;
  const left = Math.ceil((Date.parse(note.at) + days * DAY - Date.now()) / DAY);
  if (left > 14) return null;
  return left <= 1 ? "leaves within a day" : `leaves in ${left} days`;
}

function NoteRow({ note, selected, terms, keep, onSelect, onPin, onDelete }: {
  note: Post; selected: boolean; terms: string[]; keep: number | undefined; onSelect(): void; onPin(): void; onDelete(): void;
}) {
  const leaves = leaving(note, keep);
  const scope = note.place ?? (note.scope?.startsWith("folder:") ? `Folder on ${note.deviceName ?? "a paired device"}` : note.scope);
  return (
    <li className={cx("row", selected && "is-selected", note.archived && "is-archived")} onMouseDown={onSelect} aria-selected={selected}>
      <div className="row-main">
        <MarkdownSnippet className="note-body" html={note.bodyHtml}>{highlight(note.body ?? note.title, terms)}</MarkdownSnippet>
        <div className="row-meta">
          <span>
            <span className="who">{note.who}</span> wrote it <time title={new Date(note.at).toLocaleString()}>{timeAgo(note.at)}</time>
          </span>
          {note.sessionTitle && <span className="session">in “{note.sessionTitle}”</span>}
          {scope ? <ProjectBadge name={note.scope ?? scope} label={scope} /> : <span>All sessions</span>}
          {note.versions > 1 && <span>version {note.versions}</span>}
          {note.pinned && <span className="pinned">pinned</span>}
          {leaves && (
            <span className="leaving" title={`Notes leave ${keep} days after they were last written, unless pinned. Pin it to keep it.`}>
              {leaves}
            </span>
          )}
        </div>
      </div>
      <RowActions name={note.title}>
        <button type="button" className="c-button" onClick={onPin}>
          {note.pinned ? "Unpin" : "Pin"}
        </button>
        <button type="button" className="c-button" onClick={onDelete}>
          {note.archived ? "Restore" : "Delete"}
        </button>
      </RowActions>
    </li>
  );
}

export function NotesView({ tick, query, session, first }: { tick: number; query: string; session: string | null; first: number }) {
  const shell = useShell();
  const [where, setWhere] = useState("");
  const [deleted, setDeleted] = useState(false);
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (where) params.set("scope", where);
  if (deleted) params.set("archived", "1");
  if (session) params.set("session", session);
  const { data, error, reload } = useRead<Data>(`api/notes?${params}`, [tick]);
  const notes = data?.notes ?? [];
  const places = data?.places ?? [];
  const { selected, select, move, after } = useSelection(notes.map((n) => n.thread), first);
  const current = notes.find((n) => n.thread === selected);
  const terms = words(query);

  const [draft, setDraft] = useState("");
  /** Where a new note goes: what the person picked, else where the selected session works. */
  const [target, setTarget] = useState<string | null>(null);
  const chosen = target ?? (places.some((p) => p.scope === data?.current) ? data!.current! : "");
  const form = useRef<HTMLTextAreaElement>(null);
  const [composing, setComposing] = useState(false);
  const begin = () => { setDeleted(false); setComposing(true); };
  useEffect(() => { if (composing && !deleted) form.current?.focus(); }, [composing, deleted]);

  useEffect(() => {
    if (data) shell.status(query ? `${plural(data.total, "note")} match` : plural(data.total, deleted ? "deleted note" : "note"));
  }, [data]);

  const add = async () => {
    const text = draft.trim();
    if (!text) return;
    try {
      await shell.write("api/notes", { text, scope: chosen || null });
      setDraft("");
      setComposing(false);
      reload();
      const place = places.find((p) => p.scope === chosen)?.place;
      shell.toast(place ? `Added. Sessions in ${place} see it in their brief.` : "Added to the brief for all sessions.");
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };
  const mark = (note: Post, field: "archived" | "pinned", value: boolean) => shell.write("api/posts/mark", { thread: note.thread, field, value });
  const flip = async (note: Post, field: "archived" | "pinned", done: [string, string]) => {
    if (field === "archived") select(after(note.thread));
    const value = !note[field];
    try {
      await mark(note, field, value);
      reload();
      shell.toast(value ? done[0] : done[1], () => void mark(note, field, !value).then(reload, (e) => shell.toast((e as Error).message)));
    } catch (e) {
      shell.toast((e as Error).message);
    }
  };
  const deletedDays = data?.keep.deleted;
  const remove = (note: Post) =>
    flip(note, "archived", [
      deletedDays && !note.pinned ? `Moved to Deleted for ${plural(deletedDays, "day")}.` : "Moved to Deleted.",
      "Restored",
    ]);
  const pin = (note: Post) => flip(note, "pinned", ["Pinned to the top", "Unpinned"]);

  useKeys({
    j: () => move(1),
    k: () => move(-1),
    ArrowDown: () => move(1),
    ArrowUp: () => move(-1),
    n: begin,
    e: () => current && void remove(current),
    p: () => current && void pin(current),
    Escape: (event) => {
      if (!typing(event)) select(null);
    },
  });

  return (
    <>
      <div className="subbar">
        <select className="c-select" value={where} onChange={(e) => setWhere(e.target.value)} aria-label="Whose notes">
          <option value="">Everywhere</option>
          <option value="mac">All sessions</option>
          {places.map((p) => (
            <option key={p.scope} value={p.scope}>
              {p.place}
            </option>
          ))}
        </select>
        <span className="spacer" />
        {!composing && !deleted && <button className="c-button" type="button" onClick={begin}>New note</button>}
        <Chip active={deleted} onClick={() => setDeleted((d) => !d)} title={deletedDays ? `Deleted notes are kept for ${plural(deletedDays, "day")} unless pinned.` : "Open or restore deleted notes."}>
          Deleted
        </Chip>
      </div>
      {composing && !deleted && (
        <form
          className="note-form"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <textarea
            ref={form}
            value={draft}
            rows={3}
            maxLength={2000}
            aria-label="New note"
            placeholder="What should sessions working here know?"
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void add();
              } else if (e.key === "Escape") setComposing(false);
            }}
          />
          <div className="note-form-row">
            <label className="for">
              For{" "}
              <select className="c-select" value={chosen} onChange={(e) => setTarget(e.target.value)}>
                <option value="">all sessions</option>
                {places.map((p) => (
                  <option key={p.scope} value={p.scope}>
                    sessions in {p.place}
                  </option>
                ))}
              </select>
            </label>
            <span className="spacer" />
            <button type="button" className="c-button" onClick={() => setComposing(false)}>Close</button>
            <button type="submit" className="c-button c-button--primary" disabled={!draft.trim()} title="⌘↵">
              Add note
            </button>
          </div>
        </form>
      )}
      {error && <p className="banner">{error}</p>}
      {data && notes.length === 0 && (
        <div className="empty">{query ? `No notes match “${query}”.` : deleted ? "Nothing deleted." : "No notes yet. Sessions read your notes in their brief when they start."}</div>
      )}
      <ol className="rows">
        {notes.map((n) => (
          <NoteRow
            key={n.thread}
            note={n}
            terms={terms}
            selected={n.thread === selected}
            keep={data?.keep.notes}
            onSelect={() => select(n.thread)}
            onPin={() => void pin(n)}
            onDelete={() => void remove(n)}
          />
        ))}
      </ol>
    </>
  );
}
