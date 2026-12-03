// The paired catalog has its own allowlist. The owner's full database export also holds
// transcript context, searches and session metadata, so it is never a replication format.
import { createHash } from "node:crypto";
import { parse as parseStamp } from "@hraness/coral/hlc";
import { checkPost, LIMITS, POST_ID, THREAD_ID, type PostFile, type PostKind, type PostRow } from "./posts.ts";
import { findCredential, scrubText } from "./scrub.ts";
import type { LinksStore, Mark } from "./store.ts";
import type { Principal } from "./types.ts";
import { canonicalize } from "./url.ts";

export const HASH = /^[a-f0-9]{64}$/;
const DEVICE = /^[a-f0-9]{16}$/;
const LINK_ID = /^(?:[a-f0-9]{32}|save-(?:[a-f0-9]{16}|[0-9]{17}-[a-f0-9]{16}))$/;
const MARK_ID = /^(?:r?[a-f0-9]{16}|[0-9]{17}-[a-f0-9]{16})$/;
const SCOPE = /^(?:[a-z0-9.-]+\.[a-z]{2,}(?:\/[a-z0-9._-]+){2,8}|folder:[a-f0-9]{16})$/;
const LABEL = /^[\p{L}\p{N} ._()-]{1,80}$/u;

type Obj = Record<string, unknown>;
export function object(v: unknown): Obj {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Invalid Board sync object.");
  return v as Obj;
}
export function integer(v: unknown): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Error("Invalid Board sync offset.");
  return v as number;
}
export function stringId(v: unknown, allowed: RegExp): string {
  if (typeof v !== "string" || !allowed.test(v)) throw new Error("Invalid Board sync identifier.");
  return v;
}
function text(v: unknown, limit: number): string | undefined {
  if (v === null || v === undefined) return;
  if (typeof v !== "string" || [...v].length > limit) throw new Error("Invalid Board sync text.");
  return (
    scrubText(v)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
      .trim() || undefined
  );
}
function time(v: unknown): string {
  if (typeof v !== "string" || v.length > 32 || !Number.isFinite(Date.parse(v))) throw new Error("Invalid Board sync time.");
  return new Date(v).toISOString();
}
export function sharedUrl(input: unknown): string | undefined {
  if (typeof input !== "string" || input.length > 4096 || /REDACTED/i.test(input)) return;
  const c = canonicalize(input);
  if (!c || c.secret || c.action || findCredential(c.url)) return;
  const u = new URL(c.url);
  // An IP, a local domain or an unqualified service name would point at a different network on the other device.
  if (
    !u.hostname.includes(".") ||
    u.hostname.startsWith("[") ||
    /^[.0-9]+$/.test(u.hostname) ||
    /\.(?:local|localhost|internal|lan|home\.arpa)\.?$/i.test(u.hostname)
  )
    return;
  // Keep plain anchors. Fragments with parameters can be client-side credentials and never identify a link.
  if (u.hash && !/^#[\w.-]{1,76}$/.test(u.hash)) u.hash = "";
  return u.href;
}
function principal(v: unknown): Principal {
  const p = object(v);
  if (p.kind !== "human" && p.kind !== "agent" && p.kind !== "automation") throw new Error("Invalid Board post author.");
  // Include only the public model/provider name for credit. Session identifiers and runtime attribution stay local.
  const name = (v: unknown) => (typeof v === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(v) && scrubText(v) === v ? v : undefined);
  if (p.kind === "agent") {
    const app = p.app === "codex" || p.app === "claude-code" ? p.app : undefined;
    return { kind: "agent", provider: name(p.provider), model: name(p.model), app };
  }
  return p.kind === "human" && p.via === "relay" ? { kind: "human", via: "relay" } : { kind: p.kind };
}
export function originName(v: unknown): string | undefined {
  return typeof v === "string" && LABEL.test(v) && scrubText(v) === v ? v : undefined;
}

interface Post {
  t: "post";
  id: string;
  thread: string;
  kind: PostKind;
  at: string;
  title: string;
  why?: string;
  url?: string;
  body?: string;
  name?: string;
  scope: string | null;
  place?: string;
  files?: PostFile[];
  entry?: string;
  by: Principal;
  device: string;
  deviceName?: string;
  available: boolean;
}
interface Link {
  t: "link";
  id: string;
  device: string;
  url: string;
  at: string;
  relation: "saved" | "sent";
  title?: string;
  note?: string;
}
interface Edit {
  t: "mark";
  id: string;
  target: string;
  /** Public address hash for an archived post, even when its source version is gone. */
  linkKey?: string;
  field: "title" | "pinned" | "archived";
  value: boolean | string | null;
  stamp: string;
  device: string;
}
export type BoardRecord = Post | Link | Edit;

/** Validate the same representation before sending it and before applying a decoded frame. */
export function record(input: unknown): BoardRecord {
  const r = object(input);
  const device = stringId(r.device, DEVICE);
  if (r.t === "link") {
    const url = sharedUrl(r.url);
    if (!url || (r.relation !== "saved" && r.relation !== "sent")) throw new Error("Invalid shared link.");
    return {
      t: "link",
      id: stringId(r.id, LINK_ID),
      device,
      at: time(r.at),
      url,
      relation: r.relation,
      // A transcript's Markdown label can contain conversation text. Only an explicit save has an authored title/note.
      title: r.relation === "saved" ? text(r.title, 300) : undefined,
      note: r.relation === "saved" ? text(r.note, 2000) : undefined,
    };
  }
  if (r.t === "mark") {
    const target =
      typeof r.target === "string" && r.target.startsWith("post:")
        ? "post:" + stringId(r.target.slice(5), THREAD_ID)
        : canonicalize(sharedUrl(r.target) ?? "")?.key;
    if (!target || (r.field !== "title" && r.field !== "archived" && !(r.field === "pinned" && target.startsWith("post:"))))
      throw new Error("Invalid shared edit.");
    if (r.field !== "title" && typeof r.value !== "boolean") throw new Error("Invalid shared edit value.");
    const stamp = stringId(r.stamp, /^\d{17}-[a-f0-9]{16}(?:~[a-f0-9]{16})?$/);
    if (!parseStamp(stamp)) throw new Error("Invalid Board edit time.");
    return {
      t: "mark",
      id: stringId(r.id, MARK_ID),
      device,
      target,
      field: r.field,
      ...(r.field === "archived" && target.startsWith("post:") && r.linkKey !== undefined
        ? { linkKey: stringId(r.linkKey, /^[a-f0-9]{32}$/) } : {}),
      stamp,
      value: r.field === "title" ? (text(r.value, target.startsWith("post:") ? 120 : 300) ?? null) : (r.value as boolean),
    };
  }
  if (r.t !== "post") throw new Error("Unknown Board record.");
  const id = stringId(r.id, POST_ID),
    thread = stringId(r.thread, THREAD_ID),
    at = time(r.at),
    by = principal(r.by);
  const scope = r.scope == null ? null : stringId(r.scope, SCOPE);
  const name = text(r.name, LIMITS.name);
  if ((!name && thread !== id) || (name && !thread.startsWith("n"))) throw new Error("Invalid Board thread.");
  if (!["link", "page", "file", "note"].includes(String(r.kind))) throw new Error("Unknown Board post kind.");
  const kind = r.kind as PostKind;
  const url = kind === "link" ? sharedUrl(r.url) : undefined;
  if (kind === "link" && !url) throw new Error("Invalid posted address.");
  if (kind === "file" && (!Array.isArray(r.files) || r.files.length > LIMITS.files)) throw new Error("Invalid Board file manifest.");
  const files =
    kind === "file"
      ? (r.files as unknown[]).map((v) => {
          const f = object(v);
          if (typeof f.path !== "string" || /[\x00-\x1f\x7f]/.test(f.path) || scrubText(f.path) !== f.path || findCredential(f.path))
            throw new Error("Invalid shared post filename.");
          return { path: f.path, bytes: integer(f.bytes), sha256: stringId(f.sha256, HASH) };
        })
      : undefined;
  // A serving process is meaningful only at the origin. Validate via checkPost but never put its address on the wire.
  const p = checkPost({
    id,
    at,
    by,
    kind,
    name,
    scope,
    title: text(r.title, LIMITS.title) ?? "",
    why: text(r.why, LIMITS.why),
    url: kind === "page" ? "http://localhost/" : url,
    body: kind === "note" ? text(r.body, LIMITS.note) : undefined,
    files,
    entry: kind === "file" ? text(r.entry, 240) : undefined,
  });
  return {
    t: "post",
    id,
    thread,
    kind,
    at,
    by,
    device,
    deviceName: originName(r.deviceName),
    title: p.title,
    why: p.why,
    body: p.body,
    name,
    scope,
    place: scope?.startsWith("folder:") ? undefined : scope?.split("/").at(-1),
    url,
    files: p.files,
    entry: p.entry,
    available: kind === "file" && r.available === true,
  };
}

export interface JournalEntry {
  seq: number;
  kind: string;
  ref: string;
}
export const eligibleLink = "by_kind = 'human' AND relation IN ('sent','saved') AND secret = 0 AND action = 0";
function projected(store: LinksStore, row: JournalEntry): BoardRecord | null {
  const { db } = store;
  let raw: unknown;
  if (row.kind === "post") {
    const p = db.query("SELECT * FROM posts WHERE id = ?").get(row.ref) as PostRow | null;
    if (!p) return null;
    const scope =
      !p.scope || SCOPE.test(p.scope)
        ? p.scope
        : "folder:" +
          createHash("sha256")
            .update(p.device + "\n" + p.scope)
            .digest("hex")
            .slice(0, 16);
    const origin = db.query("SELECT name FROM board_origins WHERE device = ?").get(p.device) as { name: string } | null;
    raw = {
      t: "post",
      id: p.id,
      thread: p.thread,
      kind: p.kind,
      title: p.title,
      at: p.at,
      why: p.why,
      url: p.url,
      body: p.body,
      name: p.name,
      scope,
      files: p.files ? JSON.parse(p.files) : undefined,
      entry: p.entry,
      by: JSON.parse(p.by_json),
      device: p.device,
      deviceName: p.device === store.device.id ? store.device.name : origin?.name,
      available: !!p.files_here,
    };
  } else if (row.kind === "link") {
    const s = db.query("SELECT id,url,at,device,relation,label,note FROM sightings WHERE id=? AND " + eligibleLink).get(row.ref) as
      (Link & { label: string | null }) | null;
    if (!s) return null;
    raw = { ...s, t: "link", title: s.label };
  } else if (row.kind === "mark") {
    const m = db.query("SELECT b.*, m.post_link_key FROM board_marks b LEFT JOIN marks m ON m.id=b.id WHERE b.id=?")
      .get(row.ref) as (Mark & { post_link_key: string | null }) | null;
    if (!m) return null;
    raw = { t: "mark", id: m.id, target: m.key, field: m.field, value: JSON.parse(m.value), stamp: m.stamp, device: m.device,
      linkKey: m.post_link_key ?? undefined };
  } else return null;
  return record(raw);
}

export function catalogRecord(store: LinksStore, row: JournalEntry): BoardRecord | null {
  // Historical imports may contain malformed JSON or an old unchecked shape. Skip that row without stalling later pages.
  try {
    return projected(store, row);
  } catch {
    return null;
  }
}
