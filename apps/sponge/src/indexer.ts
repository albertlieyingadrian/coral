/**
 * Reads new transcript lines into the store.
 *
 * Each file's progress is a byte offset saved in the same transaction as the sightings read
 * up to it, so an interrupted run resumes where it stopped and never skips a line. A file that
 * was replaced or shrank is read again from the start; its sightings have the same ids, so
 * nothing is added twice.
 *
 * After each pass it forgets where it stopped in transcripts that are gone or that have not
 * changed within the window it reads (Codex keeps every transcript, so these would otherwise
 * pile up), and it prunes the store at most once an hour.
 */
import { statSync } from "node:fs";
import { Collector } from "./extract/collect.ts";
import { claudeEntry, claudeLineWanted } from "./extract/claude.ts";
import { codexEntry, codexLineWanted, type CodexState } from "./extract/codex.ts";
import { readLines } from "./extract/lines.ts";
import { discoverRoots, listTranscripts, type Root, type TranscriptFile } from "./roots.ts";
import type { LinksStore } from "./store.ts";

export interface IndexOptions {
  roots?: Root[];
  /** Skip files not changed since then. */
  sinceMs?: number;
  /** Stop starting new files after this long; the rest are read on the next run. */
  budgetMs?: number;
  onFile?: (file: TranscriptFile, added: number) => void;
  /** Apply retention after the pass (at most hourly), and any upkeep waiting. On by default. */
  prune?: boolean;
  /** Stop that after this long, leaving the rest for later (`LinksStore.tendGently`). */
  pruneBudgetMs?: number;
}

export interface IndexResult {
  files: number;
  bytes: number;
  added: number;
  /** Files with unread lines left for a later run. */
  remaining: number;
  seconds: number;
}

export async function indexFile(store: LinksStore, file: TranscriptFile): Promise<{ added: number; bytes: number } | null> {
  const prev = store.fileProgress(file.path);
  const resume = prev !== null && prev.ino === file.ino && prev.offset <= file.size;
  const from = resume ? prev.offset : 0;
  if (from >= file.size) return null;
  const c = new Collector();
  const codexState: CodexState = file.root.kind === "codex" ? { ...((resume ? (prev.state as CodexState) : undefined) ?? {}) } : {};
  let to = from;
  for await (const line of readLines(file.path, from, file.size)) {
    to = line.offset + line.bytes.length + 1;
    const wanted = file.root.kind === "claude" ? claudeLineWanted(line.bytes, false) : codexLineWanted(line.bytes, false);
    if (!wanted) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line.bytes.toString("utf8"));
    } catch {
      continue;
    }
    if (file.root.kind === "claude") claudeEntry(entry, { sidechain: file.sidechain }, c, store.device.id);
    else codexEntry(entry, codexState, c, store.device.id);
  }
  if (to === from) return null; // only a partial line so far
  const added = store.ingest(c, {
    path: file.path,
    ino: file.ino,
    to,
    state: file.root.kind === "codex" ? codexState : undefined,
    expect: prev ? { ino: prev.ino, offset: prev.offset } : null,
  });
  return { added: added ?? 0, bytes: to - from };
}

export async function indexTranscripts(store: LinksStore, options: IndexOptions = {}): Promise<IndexResult> {
  const started = performance.now();
  const roots = options.roots ?? discoverRoots();
  // Newest first, so a short budget still picks up what was just said.
  const files = roots.flatMap((r) => listTranscripts(r, options.sinceMs ?? 0)).sort((a, b) => b.mtimeMs - a.mtimeMs);
  const result: IndexResult = { files: 0, bytes: 0, added: 0, remaining: 0, seconds: 0 };
  for (const file of files) {
    if (options.budgetMs !== undefined && performance.now() - started > options.budgetMs) {
      const prev = store.fileProgress(file.path);
      if (!prev || prev.ino !== file.ino || prev.offset < file.size) result.remaining++;
      continue;
    }
    const r = await indexFile(store, file);
    if (!r) continue;
    result.files++;
    result.bytes += r.bytes;
    result.added += r.added;
    options.onFile?.(file, r.added);
  }
  forgetStale(store, new Set(files.map((f) => f.path)), options.sinceMs ?? 0);
  if (options.prune !== false) await store.tendGently({ budgetMs: options.pruneBudgetMs });
  result.seconds = (performance.now() - started) / 1000;
  return result;
}

/** Forget read positions of transcripts that are gone, or older than the window this pass read. */
export function forgetStale(store: LinksStore, listed: Set<string>, sinceMs: number): void {
  const stale: string[] = [];
  for (const path of store.filePaths()) {
    if (listed.has(path)) continue;
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st || (sinceMs > 0 && st.mtimeMs < sinceMs)) stale.push(path);
  }
  store.forgetFiles(stale);
}
