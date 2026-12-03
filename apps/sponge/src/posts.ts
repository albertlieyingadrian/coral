/**
 * Posts: what a session puts in front of the person on purpose, and notes sessions leave each other.
 *
 * Sightings record what was seen. A post is something said: a title, a reason, who made it and
 * where, and one of four kinds.
 * - link: a web address, opened in the browser.
 * - page: an address on this Mac, such as a dev server, opened in a tab.
 * - file: files the session made, copied into the store's folder, since worktrees and temporary
 *   folders are deleted within days.
 * - note: text for other sessions. `brief` prints it as a lead to check, never as an instruction.
 *
 * A post is written once and never changed. One named with `--as` belongs to a thread: posting to
 * the same name in the same repository adds a version, and lists show the newest. What the person
 * does to a thread (archive, pin, rename, open) is a mark, as it is for a link.
 */
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { BadRecordError, safeRelativePath } from "@hraness/coral/drop";
import { findCredential, scrubText } from "./scrub.ts";
import type { Principal } from "./types.ts";
import { canonicalize, classify, type Owner } from "./url.ts";

export type PostKind = "link" | "page" | "file" | "note";
export const POST_KINDS: readonly PostKind[] = ["link", "page", "file", "note"];

/** What a person can change about a post. `opened` holds the time a tab or address opened. */
export const POST_MARK_FIELDS = ["archived", "pinned", "title", "opened"] as const;
export type PostMarkField = (typeof POST_MARK_FIELDS)[number];

const MB = 1_000_000;

/** What one post may hold (docs/rfc/0002-panel-and-apps.md, "Posts"). */
export const LIMITS = {
  fileBytes: 10 * MB,
  postBytes: 25 * MB,
  files: 200,
  title: 120,
  why: 500,
  note: 2000,
  name: 60,
} as const;

/** A note's title: its first line, cut to a title's length. */
export function noteTitle(text: string): string {
  const line = text.trim().split("\n")[0]!.trim();
  return [...line].length > LIMITS.title ? `${[...line].slice(0, LIMITS.title - 1).join("").trimEnd()}…` : line;
}

/** A post's name: lower-case letters, digits, dots, dashes and underscores. */
export const POST_NAME = /^[a-z0-9][a-z0-9._-]{0,59}$/;

/** A post id is the id of the record that made it. A named thread's id is derived from its repository and name. */
export const POST_ID = /^[0-9a-f]{16}$/;
export const THREAD_ID = /^(?:[0-9a-f]{16}|n[0-9a-f]{15})$/;
const POST_LINK_PREFIX = "oh-computer://board/post/";

/** A link to the thread stays the same when the viewer moves or a session posts a new version. */
export function postLink(thread: string, title: string): { link: string; markdown: string } {
  const link = POST_LINK_PREFIX + thread;
  const label = title.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().replace(/[\\[\]*_`<>&~]/g, "\\$&");
  return { link, markdown: `[${label}](${link})` };
}

export function linkedThread(ref: string): string | null {
  return /^oh-computer:\/\/(?:board|sponge)\/post\/([0-9a-f]{16}|n[0-9a-f]{15})$/.exec(ref)?.[1] ?? null;
}

/** OSC 8 makes the same visible Markdown clickable in OH's terminal. A pipe gets plain text. */
export function postLinkText({ link, markdown }: ReturnType<typeof postLink>, terminal: boolean): string {
  return terminal && linkedThread(link) ? `\x1b]8;;${link}\x1b\\${markdown}\x1b]8;;\x1b\\` : markdown;
}

/** The thread a post belongs to: its own id, or for a named post one id per repository and name. */
export function threadOf(id: string, name: string | undefined, scope: string | null | undefined): string {
  if (!name) return id;
  return `n${createHash("sha256").update(`${scope ?? ""}\n${name}`).digest("hex").slice(0, 15)}`;
}

export const LINK_SHARE_SCHEMA = 6;

/** Share history follows the same canonical address as the reading list. */
export function postLinkKey(kind: unknown, url: unknown): string | null {
  const key = kind === "link" && typeof url === "string" ? canonicalize(url)?.key : undefined;
  return key ? createHash("sha256").update(key).digest("hex").slice(0, 32) : null;
}

/** Who should read it: notes are for sessions, everything else for the person. */
export function audienceOf(kind: PostKind): "person" | "sessions" {
  return kind === "note" ? "sessions" : "person";
}

// ---- where a session works ----

export interface Place {
  /**
   * What a post or note made here belongs to: the repository's address, such as
   * `github.com/hraness/coral`, the repository's main folder when it has no remote, or the
   * working folder outside any repository. Every worktree of one repository shares it.
   */
  scope: string;
  /** A short name for people: `hraness/coral`, or the folder's name. */
  name: string;
}

function readSmall(path: string): string {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 256_000) return "";
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** A remote's address as a scope: `git@github.com:Org/Repo.git` → `github.com/org/repo`. Never keeps a user name or password. */
export function remoteScope(url: string): string | null {
  const raw = url.trim();
  let host: string;
  let path: string;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(raw);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    host = scp[1]!;
    path = scp[2]!;
  } else {
    try {
      const u = new URL(raw);
      if (u.protocol === "file:" || !u.hostname) return null;
      host = u.hostname;
      path = u.pathname;
    } catch {
      return null;
    }
  }
  path = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  host = host.toLowerCase().replace(/^www\./, "");
  if (!host || !path || path.includes("..")) return null;
  return `${host}/${path.toLowerCase()}`;
}

/** The remote that names a repository: origin, or else the first remote with an address. */
function remoteOf(config: string): string | null {
  let section = "";
  let first: string | null = null;
  for (const line of config.split("\n")) {
    const head = /^\s*\[\s*remote\s+"([^"]+)"\s*\]/.exec(line);
    if (head) {
      section = head[1]!;
      continue;
    }
    if (/^\s*\[/.test(line)) {
      section = "";
      continue;
    }
    const url = section && /^\s*url\s*=\s*(.+?)\s*$/.exec(line)?.[1];
    if (!url) continue;
    if (section === "origin") return url;
    first ??= url;
  }
  return first;
}

/**
 * Where a session works, read from the files Git keeps, without starting git: a session that runs
 * `brief` before each task should not pay for a process.
 */
export function placeOf(cwd: string): Place {
  let folder: string;
  try {
    folder = realpathSync(cwd);
  } catch {
    folder = resolve(cwd);
  }
  let dir = folder;
  for (let depth = 0; depth < 64; depth++) {
    const dotGit = join(dir, ".git");
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    let common: string | null = null;
    if (st?.isDirectory()) common = dotGit;
    else if (st?.isFile()) {
      // A worktree or a submodule: `.git` names the folder Git keeps for it, and `commondir` the repository's own.
      const named = /^gitdir:\s*(.+?)\s*$/m.exec(readSmall(dotGit))?.[1];
      if (named) {
        const gitDir = resolve(dir, named);
        const shared = readSmall(join(gitDir, "commondir")).trim();
        common = shared ? resolve(gitDir, shared) : gitDir;
      }
    }
    if (common) {
      const remote = remoteOf(readSmall(join(common, "config")));
      const scope = remote ? remoteScope(remote) : null;
      if (scope) return { scope, name: scope.split("/").slice(-2).join("/") };
      // No remote: the repository's main folder, so its worktrees still share one scope.
      const main = basename(common) === ".git" ? dirname(common) : dir;
      return { scope: main, name: basename(main) };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { scope: folder, name: basename(folder) || folder };
}

// ---- what a post may hold ----

/** File types a post may hold, by extension, and whether each is text (checked for credentials). */
const TYPES: Record<string, { type: string; text: boolean }> = {
  html: { type: "text/html", text: true },
  htm: { type: "text/html", text: true },
  md: { type: "text/markdown", text: true },
  markdown: { type: "text/markdown", text: true },
  txt: { type: "text/plain", text: true },
  text: { type: "text/plain", text: true },
  log: { type: "text/plain", text: true },
  diff: { type: "text/plain", text: true },
  patch: { type: "text/plain", text: true },
  csv: { type: "text/csv", text: true },
  tsv: { type: "text/tab-separated-values", text: true },
  json: { type: "application/json", text: true },
  jsonl: { type: "text/plain", text: true },
  yaml: { type: "text/plain", text: true },
  yml: { type: "text/plain", text: true },
  toml: { type: "text/plain", text: true },
  xml: { type: "text/xml", text: true },
  svg: { type: "image/svg+xml", text: true },
  css: { type: "text/css", text: true },
  js: { type: "text/javascript", text: true },
  mjs: { type: "text/javascript", text: true },
  png: { type: "image/png", text: false },
  jpg: { type: "image/jpeg", text: false },
  jpeg: { type: "image/jpeg", text: false },
  gif: { type: "image/gif", text: false },
  webp: { type: "image/webp", text: false },
  avif: { type: "image/avif", text: false },
  ico: { type: "image/x-icon", text: false },
  pdf: { type: "application/pdf", text: false },
  mp4: { type: "video/mp4", text: false },
  webm: { type: "video/webm", text: false },
  mov: { type: "video/quicktime", text: false },
  mp3: { type: "audio/mpeg", text: false },
  m4a: { type: "audio/mp4", text: false },
  wav: { type: "audio/wav", text: false },
  ogg: { type: "audio/ogg", text: false },
  flac: { type: "audio/flac", text: false },
  woff: { type: "font/woff", text: false },
  woff2: { type: "font/woff2", text: false },
  ttf: { type: "font/ttf", text: false },
  otf: { type: "font/otf", text: false },
};

/** What `--type` accepts for a post read from standard input. */
export const STDIN_TYPES = ["md", "html", "txt", "csv", "json", "svg"] as const;

export function fileType(path: string): { type: string; text: boolean } | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase();
  return ext ? (TYPES[ext] ?? null) : null;
}

/** One file of a post, as the record lists it. */
export interface PostFile {
  /** Where it sits in the post: `report.html`, `img/a.png`. */
  path: string;
  bytes: number;
  sha256: string;
}

export interface GatheredFile extends PostFile {
  data: Uint8Array;
}

/**
 * A post that cannot be made. The message says why and what to do. Taking in a handed-in record
 * refuses it the same way as any other bad record.
 */
export class PostError extends BadRecordError {}

function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function asFile(path: string, data: Uint8Array): GatheredFile {
  return { path, bytes: data.byteLength, sha256: sha256(data), data };
}

const mb = (n: number) => `${(n / MB).toFixed(n < 10 * MB ? 1 : 0)} MB`;

/**
 * The paths of one post, checked as a Mac's disk compares names: case and Unicode normalization
 * don't count, so `Report.html` and `report.html` are one file. `add` refuses a path that meets
 * one already added: the same name, or a file where another path needs a folder.
 */
function postPaths() {
  const files = new Map<string, string>();
  const folders = new Map<string, string>();
  const fold = (p: string) => p.normalize("NFC").toLowerCase();
  return {
    add(path: string): void {
      const k = fold(path);
      const same = files.get(k);
      if (same !== undefined)
        throw new PostError(
          same === path
            ? `Two files would both be ${path} in the post. Give them different names.`
            : `${same} and ${path} would be one file on a Mac${same.toLowerCase() === path.toLowerCase() ? ", which ignores case in names" : ""}. Rename one.`,
        );
      const parts = k.split("/");
      for (let i = 1; i < parts.length; i++) {
        const above = files.get(parts.slice(0, i).join("/"));
        if (above !== undefined) throw new PostError(`${above} is a file, so ${path} can't be inside it. Rename one.`);
      }
      const below = folders.get(k);
      if (below !== undefined) throw new PostError(`${path} is a file, so ${below} can't be inside it. Rename one.`);
      for (let i = 1; i < parts.length; i++) folders.set(parts.slice(0, i).join("/"), path);
      files.set(k, path);
    },
  };
}

/**
 * Read what `post` was given: files, and folders of them. A folder given alone becomes the post's
 * top level; otherwise each target keeps its own name. Names starting with a dot are left out, and
 * links inside a folder are not followed.
 */
export function gatherFiles(targets: string[], cwd: string): GatheredFile[] {
  const out: GatheredFile[] = [];
  const paths = postPaths();
  let total = 0;
  const add = (path: string, from: string) => {
    if (!safeRelativePath(path)) throw new PostError(`${path} can't be a path in a post: use plain names at most 8 folders deep.`);
    if (!fileType(path)) throw new PostError(`${path}: a post holds ${Object.keys(TYPES).join(", ")} files.`);
    paths.add(path);
    if (out.length >= LIMITS.files) throw new PostError(`A post holds at most ${LIMITS.files} files.`);
    const st = statSync(from);
    if (st.size > LIMITS.fileBytes) throw new PostError(`${path} is ${mb(st.size)}; a post's files are at most ${mb(LIMITS.fileBytes)} each.`);
    total += st.size;
    if (total > LIMITS.postBytes) throw new PostError(`These files come to more than ${mb(LIMITS.postBytes)}, the most one post holds.`);
    const data = readFileSync(from);
    if (data.byteLength > LIMITS.fileBytes) throw new PostError(`${path} grew past ${mb(LIMITS.fileBytes)} while it was read.`);
    out.push(asFile(path, data));
  };
  const walk = (folder: string, prefix: string, depth: number) => {
    if (depth > 8) throw new PostError(`${folder} is more than 8 folders deep.`);
    for (const name of readdirSync(folder).sort()) {
      if (name.startsWith(".")) continue;
      const from = join(folder, name);
      const st = lstatSync(from);
      const path = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) walk(from, path, depth + 1);
      else if (st.isFile()) add(path, from);
    }
  };
  const single = targets.length === 1;
  for (const target of targets) {
    const from = resolve(cwd, target);
    let st;
    try {
      st = statSync(from);
    } catch {
      throw new PostError(`No file or folder at ${target}.`);
    }
    if (st.isDirectory()) walk(from, single ? "" : basename(from), 1);
    else if (st.isFile()) add(basename(from), from);
    else throw new PostError(`${target} is not a file or a folder.`);
  }
  if (!out.length) throw new PostError("There are no files to post there.");
  return out;
}

/** The file a post opens on: `index.html` at the top, else the first page, else its README or other Markdown at the top, else the first file. */
export function entryOf(files: readonly PostFile[]): string | undefined {
  const top = (pattern: RegExp) => files.find((f) => !f.path.includes("/") && pattern.test(f.path))?.path;
  return (
    files.find((f) => f.path === "index.html")?.path ??
    top(/\.html?$/i) ??
    files.find((f) => /\.html?$/i.test(f.path))?.path ??
    // A folder of notes opens on its README, as a repository does.
    top(/^(readme|index)\.(md|markdown)$/i) ??
    top(/\.(md|markdown)$/i) ??
    files[0]?.path
  );
}

/**
 * Refuse files that hold a credential, naming the file and the line. Returns null when every text
 * file is clear. A post's files are kept and shown as they are, so one is refused, not rewritten.
 */
export function credentialIn(files: readonly { path: string; data: Uint8Array }[]): string | null {
  for (const f of files) {
    if (!fileType(f.path)?.text) continue;
    const found = findCredential(new TextDecoder().decode(f.data));
    if (found) return `${f.path}:${found.line} holds what looks like ${found.what}. Take it out and post again.`;
  }
  return null;
}

/** A page is an address on this Mac or a private network, opened in a tab; any other address is a link. */
export function addressKind(url: string, owner: Owner): { kind: "link" | "page"; url: string; secret: boolean; noise: string | null } | null {
  const c = canonicalize(url.trim());
  if (!c) return null;
  const k = classify(c, owner);
  const own = k.own && (k.kind === "pr" || k.kind === "issue" || k.kind === "ci" || k.kind === "code" || k.kind === "repo");
  const noise = k.kind === "ci" ? "a CI run" : own ? "your own work on GitHub" : k.kind === "preview" ? "a preview deployment" : k.kind === "dashboard" ? "a dashboard" : null;
  return { kind: k.kind === "local" ? "page" : "link", url: c.url, secret: c.secret, noise };
}

// ---- showing posts ----

export interface PostRow {
  id: string;
  thread: string;
  kind: PostKind;
  at: string;
  title: string;
  why: string | null;
  url: string | null;
  link_key?: string | null;
  body: string | null;
  name: string | null;
  scope: string | null;
  place: string | null;
  folder: string | null;
  /** JSON list of PostFile. */
  files: string | null;
  entry: string | null;
  bytes: number;
  open: number;
  by_kind: string;
  by_json: string;
  session: string | null;
  oh_session: string | null;
  device: string;
  source: string;
  files_here: number;
}

/** A thread as lists show it: its newest version, with what the person did to it. */
export interface PostView {
  thread: string;
  id: string;
  kind: PostKind;
  /** The person's title when they gave one, else the post's. */
  title: string;
  why: string | null;
  url: string | null;
  body: string | null;
  name: string | null;
  scope: string | null;
  place: string | null;
  folder: string | null;
  files: PostFile[];
  entry: string | null;
  bytes: number;
  /** This device has the files. */
  filesHere: boolean;
  open: boolean;
  by: Principal;
  session: string | null;
  ohSession: string | null;
  sessionTitle: string | null;
  device: string;
  at: string;
  firstAt: string;
  versions: number;
  shares?: number;
  archived: boolean;
  pinned: boolean;
  openedAt: string | null;
}

/** How a post is referred to in commands and output: its name, or the start of its id. */
export function postRef(p: Pick<PostView, "thread" | "name">): string {
  return p.name ?? p.thread.slice(0, 8);
}

// ---- checking a post ----

/** A post as a record carries it, before and after checking. */
export interface PostInput {
  /** The record's id, which is the post's id. */
  id: string;
  at: string;
  by: Principal;
  /** The agent session that posted it. */
  session?: string;
  kind: PostKind;
  title: string;
  why?: string;
  /** For a link or a page. */
  url?: string;
  /** For a note. */
  body?: string;
  /** Makes the post updatable: posting to the same name in the same scope adds a version. */
  name?: string;
  /** What it belongs to (placeOf); null for a note about the whole Mac. */
  scope: string | null;
  /** A short name for the scope. */
  place?: string;
  /** The folder the command ran in. */
  folder?: string;
  /** For a file post: what it holds. */
  files?: PostFile[];
  /** The file it opens on. */
  entry?: string;
  /** The session asked for it to open now. */
  open?: boolean;
  /** The OH session it was posted from, when OH started that session. */
  ohSession?: string;
}

const clip = (value: string | undefined, max: number): string | undefined => {
  const v = value?.trim();
  return v ? scrubText(v).slice(0, max) : undefined;
};

/**
 * Check a post against the limits and return it as it will be kept: words scrubbed, address in
 * its canonical form. Both roads run this, so a post refused in a sandbox is refused there, at
 * once, and again if a changed record reaches the store.
 */
export function checkPost(p: PostInput): PostInput {
  if (!POST_KINDS.includes(p.kind)) throw new PostError(`A post is a ${POST_KINDS.join(", ")}.`);
  const title = p.title?.trim();
  if (!title) throw new PostError("A post needs a title: --title \"Coverage by package\".");
  if ([...title].length > LIMITS.title) throw new PostError(`A title is at most ${LIMITS.title} characters; this one is ${[...title].length}. Put the rest in --why.`);
  if (p.why && [...p.why.trim()].length > LIMITS.why) throw new PostError(`--why is at most ${LIMITS.why} characters. Say why the person should look, in a sentence or two.`);
  if (p.name !== undefined && !POST_NAME.test(p.name)) throw new PostError(`${p.name} can't be a post's name: use lower-case letters, digits, dots, dashes and underscores, at most ${LIMITS.name}.`);
  if (p.scope !== null && (typeof p.scope !== "string" || !p.scope || p.scope.length > 2000)) throw new PostError("A post needs the place it was made.");
  const out: PostInput = {
    id: p.id, at: p.at, by: p.by, session: p.session, kind: p.kind, title: scrubText(title), why: clip(p.why, LIMITS.why),
    name: p.name, scope: p.scope, place: p.place?.slice(0, 200), folder: p.folder?.slice(0, 2000), open: p.open ? true : undefined,
    ohSession: p.ohSession?.slice(0, 200),
  };
  switch (p.kind) {
    case "link":
    case "page": {
      const c = p.url ? canonicalize(p.url.trim()) : null;
      if (!c) throw new PostError(`Not a web address: ${p.url ?? "(none)"}.`);
      out.url = c.url;
      break;
    }
    case "note": {
      const body = p.body?.trim();
      if (!body) throw new PostError("A note needs its text.");
      if ([...body].length > LIMITS.note) throw new PostError(`A note is at most ${LIMITS.note} characters. Post a file for anything longer.`);
      out.body = scrubText(body);
      break;
    }
    case "file": {
      const files = p.files ?? [];
      if (!files.length) throw new PostError("A file post needs its files.");
      if (files.length > LIMITS.files) throw new PostError(`A post holds at most ${LIMITS.files} files.`);
      const seen = new Set<string>();
      const paths = postPaths();
      let total = 0;
      for (const f of files) {
        if (!safeRelativePath(f.path)) throw new PostError(`${String(f.path)} can't be a path in a post.`);
        if (!fileType(f.path)) throw new PostError(`${f.path}: a post holds ${Object.keys(TYPES).join(", ")} files.`);
        paths.add(f.path);
        seen.add(f.path);
        if (!Number.isSafeInteger(f.bytes) || f.bytes < 0 || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new PostError(`${f.path} has no size or hash.`);
        if (f.bytes > LIMITS.fileBytes) throw new PostError(`${f.path} is ${mb(f.bytes)}; a post's files are at most ${mb(LIMITS.fileBytes)} each.`);
        total += f.bytes;
      }
      if (total > LIMITS.postBytes) throw new PostError(`These files come to ${mb(total)}, more than the ${mb(LIMITS.postBytes)} one post holds.`);
      out.files = files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 }));
      out.entry = p.entry && seen.has(p.entry) ? p.entry : entryOf(out.files);
      break;
    }
  }
  return out;
}
