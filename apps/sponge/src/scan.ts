/**
 * Finds transcripts that changed, without reading every folder each time.
 *
 * It remembers what it saw: each folder's modification time, and each transcript's size, inode and
 * modification time as of its last read. A folder's time changes when something in it is added,
 * removed or renamed, and not when a file in it grows. So there are four ways to look, from cheap
 * to thorough:
 *
 * - `folder` reads one folder, as named by a watch event;
 * - `recent` checks the transcripts that changed lately, where sessions are writing now;
 * - `quick` checks every known folder's time and reads only those that changed, which finds new
 *   transcripts and folders (about 4 ms for 900 folders);
 * - `walk` reads every folder and checks every transcript (about 40 ms for 5,000), which also
 *   finds a transcript that grew while its watch event was lost.
 *
 * Each returns the transcripts that differ from their last read. `seen` records a read, so a
 * transcript whose read was cut short is offered again.
 */
import { readdirSync, statSync, type Dirent } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Root, TranscriptFile } from "./roots.ts";

/** How deep transcripts sit under a root; `listTranscripts` reads to the same depth. */
const MAX_DEPTH = 6;

interface Folder {
  root: Root;
  depth: number;
  mtimeMs: number;
}

export class Scanner {
  private readonly folders = new Map<string, Folder>();
  private readonly files = new Map<string, TranscriptFile>();

  /**
   * Read every folder under the roots: the transcripts that changed, and every transcript there is.
   * Forgets folders and transcripts that are gone.
   */
  walk(roots: Root[]): { changed: TranscriptFile[]; all: TranscriptFile[] } {
    const changed: TranscriptFile[] = [];
    const all: TranscriptFile[] = [];
    const folders = new Set<string>();
    for (const root of roots) this.read(root, root.path, 0, true, changed, all, folders);
    const listed = new Set(all.map((f) => f.path));
    for (const path of this.folders.keys()) if (!folders.has(path)) this.folders.delete(path);
    for (const path of this.files.keys()) if (!listed.has(path)) this.files.delete(path);
    return { changed, all };
  }

  /** Check every known folder's time, and read the ones that changed since they were read. */
  quick(): TranscriptFile[] {
    const changed: TranscriptFile[] = [];
    for (const [path, folder] of [...this.folders]) {
      const mtimeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (mtimeMs === undefined) this.forgetFolder(path);
      else if (mtimeMs !== folder.mtimeMs) this.read(folder.root, path, folder.depth, false, changed);
    }
    return changed;
  }

  /** Read one folder under a root, such as the one a watch event named. */
  folder(root: Root, path: string): TranscriptFile[] {
    const rel = relative(root.path, path);
    if (rel.startsWith("..") || isAbsolute(rel)) return [];
    const depth = rel === "" ? 0 : rel.split(sep).length;
    const changed: TranscriptFile[] = [];
    this.read(root, path, depth, false, changed);
    return changed;
  }

  /** Check the transcripts whose last read saw them change within `withinMs` of `nowMs`. */
  recent(nowMs: number, withinMs: number): TranscriptFile[] {
    const changed: TranscriptFile[] = [];
    for (const [path, last] of this.files) {
      if (last.mtimeMs < nowMs - withinMs) continue;
      const file = describe(last.root, path);
      if (!file) this.files.delete(path);
      else if (differs(file, last)) changed.push(file);
    }
    return changed;
  }

  /** The transcript was read to the size it had: offer it again only once it changes. */
  seen(file: TranscriptFile): void {
    this.files.set(file.path, file);
  }

  /** How much it remembers, for tests and `stats`. */
  get size(): { folders: number; files: number } {
    return { folders: this.folders.size, files: this.files.size };
  }

  /**
   * Read a folder: check its transcripts, and go into subfolders. `deep` goes into every subfolder;
   * otherwise only into ones not seen before, since a known folder is checked on its own.
   */
  private read(root: Root, path: string, depth: number, deep: boolean, changed: TranscriptFile[], all?: TranscriptFile[], folders?: Set<string>): void {
    if (depth > MAX_DEPTH) return;
    // Its time before reading it: an entry added while it is read changes the time again.
    const mtimeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    let entries: Dirent[];
    try {
      if (mtimeMs === undefined) throw new Error("gone");
      entries = readdirSync(path, { withFileTypes: true });
    } catch {
      this.forgetFolder(path);
      return;
    }
    this.folders.set(path, { root, depth, mtimeMs });
    folders?.add(path);
    for (const entry of entries) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (deep || !this.folders.has(child)) this.read(root, child, depth + 1, deep, changed, all, folders);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const file = describe(root, child);
        if (!file) continue;
        all?.push(file);
        const last = this.files.get(child);
        if (!last || differs(file, last)) changed.push(file);
      }
    }
  }

  private forgetFolder(path: string): void {
    this.folders.delete(path);
    const inside = path + sep;
    for (const p of this.folders.keys()) if (p.startsWith(inside)) this.folders.delete(p);
    for (const p of this.files.keys()) if (p.startsWith(inside)) this.files.delete(p);
  }
}

function describe(root: Root, path: string): TranscriptFile | null {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    return { root, path, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sidechain: root.kind === "claude" && path.includes("/subagents/") };
  } catch {
    return null;
  }
}

function differs(a: TranscriptFile, b: TranscriptFile): boolean {
  return a.size !== b.size || a.ino !== b.ino || a.mtimeMs !== b.mtimeMs;
}
