/**
 * Keeps the store current while Sponge serves, without polling.
 *
 * It watches three things:
 *
 * - each transcript folder, with everything under it;
 * - each drop folder, where sessions that may not write the store hand records in (records.ts);
 * - the store's write-ahead log, which every other program's write appends to.
 *
 * Bun's watcher on macOS can report several changes as one, and then names only one of them, even
 * when they were in different folders (measured with Bun 1.3.14: writes to three folders within a
 * few milliseconds gave one event, and in a burst one folder was never named). So an event is a
 * hint and never the whole list:
 *
 * - a round reads the folders that events named, and checks every transcript that changed in the
 *   last 15 minutes, which is where sessions are writing;
 * - 5 seconds after the first event since the last quick look, every folder's time is checked,
 *   which finds new transcripts whose events were lost;
 * - 60 seconds after the first event since the last walk, every transcript is checked, which
 *   finds an older transcript that grew while its event was lost;
 * - a full pass runs every 10 minutes whatever happens. It also finds new transcript folders and
 *   drop folders, takes in the drop folders, and starts the store's upkeep and prune beside the
 *   rounds when they are due.
 *
 * Between events nothing runs but the 10-minute timer. A backlog, such as the first reading of
 * two weeks of transcripts, is read in turns of up to 4 seconds with as long a rest after each,
 * and what just changed is read first.
 */
import { statSync, watch, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { usableDropFolders } from "@hraness/coral/drop";
import { forgetStale, indexFile } from "./indexer.ts";
import { takeIn } from "./records.ts";
import { discoverRoots, type Root, type TranscriptFile } from "./roots.ts";
import { Scanner } from "./scan.ts";
import type { LinksStore, PruneResult } from "./store.ts";

export interface LiveOptions {
  /** Where transcripts are kept; looked up again on every full pass. */
  roots?: () => Root[];
  /** The drop folders (records.ts). */
  drop?: string[];
  /** The store's file. Other programs' writes are noticed through its write-ahead log beside it. */
  storeFile?: string;
  /** Transcripts not changed since then are left alone. Asked again each round. */
  sinceMs?: () => number;
  /** How long a round waits after the first event, so a burst is read once. */
  settleMs?: number;
  quickEveryMs?: number;
  walkEveryMs?: number;
  fullEveryMs?: number;
  /** A transcript changed this recently is checked in every round. */
  hotMs?: number;
  /** A round stops starting new transcripts after this long; the rest wait for the next round. */
  budgetMs?: number;
  /** Told after each round. */
  onRound?: (round: Round) => void;
  /**
   * Told after upkeep or a prune that ran beside the rounds (`LinksStore.tendGently`), with the
   * prune's counts if one ran to its end.
   */
  onTended?: (pruned: PruneResult | null) => void;
  onError?: (where: string, error: unknown) => void;
  /** For tests: the watcher to use. */
  watch?: typeof watch;
}

export type RoundKind = "events" | "quick" | "walk" | "full";

export interface Round {
  kind: RoundKind;
  /** New sightings read from transcripts. */
  added: number;
  /** Transcripts read. */
  files: number;
  /** Records taken in from the drop folder. */
  taken: number;
  /** Another program changed the store since the last round. */
  external: boolean;
  /** Transcripts that changed and wait for a later round. */
  waiting: number;
  ms: number;
}

const ORDER: Record<RoundKind, number> = { events: 0, quick: 1, walk: 2, full: 3 };

export class Live {
  private readonly scanner = new Scanner();
  private readonly watchers = new Map<string, { watcher: FSWatcher; ino: number }>();
  private readonly settleMs: number;
  private readonly quickEveryMs: number;
  private readonly walkEveryMs: number;
  private readonly fullEveryMs: number;
  private readonly hotMs: number;
  private readonly budgetMs: number;
  private readonly watchFn: typeof watch;
  private roots: Root[] = [];
  /** Folders events named since the last round. */
  private readonly named = new Map<string, Root>();
  /** Transcripts that changed and were not read yet. */
  private readonly waiting = new Map<string, TranscriptFile>();
  private transcriptEvents = false;
  private dropEvents = false;
  private changesSinceQuick = false;
  private changesSinceWalk = false;
  /** When the backlog may be read again. */
  private restUntil = 0;
  private version: number;
  private next: RoundKind | null = null;
  private running: Promise<void> | null = null;
  /** Upkeep or a prune going on beside the rounds. */
  private tending: Promise<void> | null = null;
  /** A backlog was read in turns; when it is all read, memory it took is given back. */
  private backlog = false;
  private readonly timers: Partial<Record<"settle" | "quick" | "walk" | "full" | "more", ReturnType<typeof setTimeout>>> = {};
  private stopped = false;
  /** Resolves when the first full pass is done. */
  readonly ready: Promise<void>;

  constructor(private readonly store: LinksStore, private readonly options: LiveOptions = {}) {
    this.settleMs = options.settleMs ?? 80;
    this.quickEveryMs = options.quickEveryMs ?? 5_000;
    this.walkEveryMs = options.walkEveryMs ?? 60_000;
    this.fullEveryMs = options.fullEveryMs ?? 600_000;
    this.hotMs = options.hotMs ?? 900_000;
    this.budgetMs = options.budgetMs ?? 4_000;
    this.watchFn = options.watch ?? watch;
    this.version = dataVersion(store);
    // Watch at once, so nothing said from now on is missed, and read on the next turn of the event
    // loop, so the program that made this (`serve`) can say where it is first.
    try {
      this.arm();
    } catch (error) {
      options.onError?.("watch", error);
    }
    this.ready = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() => this.run("full"));
  }

  /** Look again soon, as if an event came. */
  poke(): void {
    this.transcriptEvents = true;
    this.dropEvents = true;
    this.schedule("settle", this.settleMs, "events");
  }

  /** Stop watching, and wait for a round in progress to finish, so the store can be closed after. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const t of Object.values(this.timers)) clearTimeout(t);
    for (const { watcher } of this.watchers.values()) watcher.close();
    this.watchers.clear();
    while (this.running || this.tending) await (this.running ?? this.tending);
  }

  /** What it watches and remembers, for tests and `stats`. */
  describe(): { watching: number; roots: number; folders: number; files: number; waiting: number } {
    return { watching: this.watchers.size, roots: this.roots.length, ...this.scanner.size, waiting: this.waiting.size };
  }

  // ---- events ----

  private onTranscript(root: Root, name: string | Buffer | null): void {
    this.transcriptEvents = true;
    this.changesSinceQuick = true;
    this.changesSinceWalk = true;
    if (typeof name === "string" && name) this.named.set(join(root.path, dirname(name)), root);
    this.afterEvent();
  }

  private onDrop(): void {
    this.dropEvents = true;
    this.afterEvent();
  }

  private afterEvent(): void {
    if (this.stopped) return;
    this.schedule("settle", this.settleMs, "events");
    if (this.changesSinceQuick) this.schedule("quick", this.quickEveryMs, "quick");
    if (this.changesSinceWalk) this.schedule("walk", this.walkEveryMs, "walk");
  }

  /** Arm a timer unless it is armed: the first event of a burst sets when the round runs. */
  private schedule(name: keyof Live["timers"], ms: number, kind: RoundKind): void {
    if (this.stopped || this.timers[name]) return;
    this.timers[name] = setTimeout(() => {
      delete this.timers[name];
      void this.run(kind);
    }, ms);
  }

  // ---- rounds ----

  /** Run a round, or run it after the one in progress. A bigger round covers a smaller one. */
  private async run(kind: RoundKind): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      if (this.next === null || ORDER[kind] > ORDER[this.next]) this.next = kind;
      return;
    }
    const round = this.round(kind);
    this.running = round;
    try {
      await round;
    } finally {
      this.running = null;
    }
    const next = this.next;
    this.next = null;
    if (next) await this.run(next);
  }

  private async round(kind: RoundKind): Promise<void> {
    const started = performance.now();
    const result: Round = { kind, added: 0, files: 0, taken: 0, external: false, waiting: 0, ms: 0 };
    // Each step on its own, so one that fails leaves the others to run.
    const step = <T>(where: string, fn: () => T): T | undefined => {
      try {
        return fn();
      } catch (error) {
        this.options.onError?.(where, error);
        return undefined;
      }
    };
    if (kind === "full") step("watch", () => this.arm());
    if (this.dropEvents || kind === "full") {
      this.dropEvents = false;
      if (this.options.drop?.length) result.taken = step("take in", () => takeIn(this.store, this.options.drop!).taken) ?? 0;
    }
    step("version", () => {
      const version = dataVersion(this.store);
      result.external = version !== this.version;
      this.version = version;
    });
    try {
      await this.transcripts(kind, result);
    } catch (error) {
      this.options.onError?.("transcripts", error);
    }
    if (kind === "full") this.tendBeside();
    result.waiting = this.waiting.size;
    result.ms = performance.now() - started;
    if (kind === "full") this.schedule("full", this.fullEveryMs, "full");
    this.options.onRound?.(result);
  }

  /**
   * Upkeep and a prune when they are due, beside the rounds rather than in one: after weeks away, or
   * new rules, they take many steps, and the rounds go on reading what is said meanwhile.
   */
  private tendBeside(): void {
    if (this.tending || this.stopped || !this.store.tendDue()) return;
    this.tending = this.store
      .tendGently({ stopped: () => this.stopped })
      .then(
        (pruned) => {
          this.options.onTended?.(pruned);
          giveBackMemory();
        },
        (error) => this.options.onError?.("prune", error),
      )
      .finally(() => {
        this.tending = null;
      });
  }

  private async transcripts(kind: RoundKind, result: Round): Promise<void> {
    const found = new Map<string, TranscriptFile>();
    const add = (files: TranscriptFile[]) => {
      for (const file of files) found.set(file.path, file);
    };
    const since = this.sinceMs();
    if (kind === "walk" || kind === "full") {
      this.changesSinceWalk = this.changesSinceQuick = false;
      const walked = this.scanner.walk(this.roots);
      add(walked.changed);
      if (kind === "full") forgetStale(this.store, new Set(walked.all.filter((f) => f.mtimeMs >= since).map((f) => f.path)), since);
    } else if (kind === "quick") {
      this.changesSinceQuick = false;
      add(this.scanner.quick());
    }
    if (this.transcriptEvents || kind !== "events") {
      this.transcriptEvents = false;
      for (const [path, root] of this.named) add(this.scanner.folder(root, path));
      this.named.clear();
      add(this.scanner.recent(Date.now(), this.hotMs));
    }
    for (const file of found.values()) this.waiting.set(file.path, file);
    if (!this.waiting.size) return;
    // While the backlog rests, read only what this round found. Newest first either way, so a
    // short budget still reads what was just said.
    const resting = performance.now() < this.restUntil;
    const files = [...(resting ? found : this.waiting).values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    const started = performance.now();
    let read = 0;
    for (const file of files) {
      // At least one a turn, so the backlog always moves.
      if (this.stopped || (read++ > 0 && performance.now() - started > this.budgetMs)) break;
      this.waiting.delete(file.path);
      if (file.mtimeMs < since) {
        this.scanner.seen(file);
        continue;
      }
      try {
        const got = await indexFile(this.store, file);
        if (got) {
          result.files++;
          result.added += got.added;
        }
        this.scanner.seen(file);
      } catch (error) {
        this.options.onError?.("index", error); // read again when it next changes, or on the next walk
      }
    }
    if (!this.waiting.size || this.stopped) {
      if (this.backlog && !this.waiting.size) {
        this.backlog = false;
        giveBackMemory();
      }
      return;
    }
    // A backlog: rest as long as this turn took, then read on.
    this.backlog = true;
    if (!resting) this.restUntil = performance.now() + Math.min(this.budgetMs, Math.max(50, performance.now() - started));
    this.schedule("more", Math.max(0, this.restUntil - performance.now()), "events");
  }

  private sinceMs(): number {
    return this.options.sinceMs?.() ?? 0;
  }

  // ---- watching ----

  /** Watch every transcript folder, drop folder and the write-ahead log, and stop watching what is gone. */
  private arm(): void {
    if (this.stopped) return;
    this.roots = (this.options.roots ?? (() => discoverRoots()))();
    const wanted = new Map<string, { path: string; recursive: boolean; on: (name: string | Buffer | null) => void }>();
    for (const root of this.roots) wanted.set(`transcripts:${root.path}`, { path: root.path, recursive: true, on: (name) => this.onTranscript(root, name) });
    const drop = this.options.drop?.length ? usableDropFolders(this.options.drop) : [];
    for (const folder of drop) wanted.set(`drop:${folder}`, { path: folder, recursive: false, on: () => this.onDrop() });
    if (this.options.storeFile) {
      // Every commit appends to the log, and nothing else writes it, so reads never wake us.
      wanted.set("log", { path: `${this.options.storeFile}-wal`, recursive: false, on: () => this.afterLog() });
    }
    for (const [key, entry] of this.watchers) {
      const want = wanted.get(key);
      const ino = want ? statSync(want.path, { throwIfNoEntry: false })?.ino : undefined;
      if (ino === undefined || ino !== entry.ino) {
        entry.watcher.close();
        this.watchers.delete(key);
      }
    }
    for (const [key, want] of wanted) {
      if (this.watchers.has(key)) continue;
      const ino = statSync(want.path, { throwIfNoEntry: false })?.ino;
      if (ino === undefined) continue;
      try {
        const watcher = this.watchFn(want.path, { recursive: want.recursive }, (_type, name) => want.on(name));
        watcher.on("error", (error) => {
          this.options.onError?.("watch", error);
          watcher.close();
          if (this.watchers.get(key)?.watcher === watcher) this.watchers.delete(key);
        });
        this.watchers.set(key, { watcher, ino });
      } catch (error) {
        this.options.onError?.("watch", error);
      }
    }
  }

  private afterLog(): void {
    // Only a check of the store's version; transcripts are left for their own events.
    if (this.stopped) return;
    this.schedule("settle", this.settleMs, "events");
  }
}

/** Changes when another connection commits to the store, and never for this one's own writes. */
function dataVersion(store: LinksStore): number {
  return (store.db.query("PRAGMA data_version").get() as { data_version: number }).data_version;
}

/**
 * Collect garbage now, once a backlog or a prune is done. Reading a backlog takes memory a few
 * transcripts at a time, and the runtime keeps what it freed for a long time while the program
 * waits for the next event: measured on the helper, 95 MB four minutes after a backlog of 1 GB.
 */
function giveBackMemory(): void {
  Bun.gc(true);
}
