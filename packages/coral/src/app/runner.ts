/**
 * Runs an app's server: its `server.ts` in a worker thread, one at a time.
 *
 * - An edit starts a fresh thread. New calls go to it while the old one finishes the calls it
 *   has, so an edit never cuts a call short.
 * - A call that holds the thread longer than `hangMs` (10 seconds) means the server is stuck:
 *   the thread is stopped, its open calls get a 503, and a fresh one starts.
 * - A crash is restarted after a pause that doubles each time, up to 30 seconds, and resets
 *   once a server has run for a minute.
 * - A server that fails to load waits for the next edit, and calls get a 503 that says why.
 *
 * Answers stream: the host pulls the body a piece at a time.
 */
import type { AppInfo, Caller, HostFunctions } from "./contract.ts";
import type { FromWorker, Level, ToWorker } from "./protocol.ts";
import { jsonResponse, messageOf } from "./util.ts";

export interface ServerProblem {
  message: string;
  detail?: string;
}

export interface RunnerOptions {
  /** The app's folder. */
  folder: string;
  /** The server file's absolute path. */
  entry: string;
  app: AppInfo;
  /** The app's data folder. */
  data: string;
  /** The worker module. Defaults to `worker.ts` next to this file. */
  worker?: string | URL;
  /** How long a call may hold the server's thread, in milliseconds. 10 seconds by default. */
  hangMs?: number;
  /** What the app may ask of its host, such as `post`. */
  host?: HostFunctions;
  /** A line the server printed, or a call that failed, with its stack as `detail`. */
  onLog?(level: Level, text: string, detail?: string): void;
  /** The app said its data changed. */
  onChanged?(): void;
  /** The server failed to load, crashed or hung; null once it runs again. */
  onProblem?(problem: ServerProblem | null): void;
}

export interface ServerCall {
  method: string;
  /** From the app's root, such as `/api/items`. */
  path: string;
  /** The query, with its `?`, or empty. */
  search: string;
  headers: Headers;
  /** Moved to the worker. */
  body: ArrayBuffer | null;
  caller: Caller;
  /** Aborts when the caller leaves. */
  signal?: AbortSignal;
}

const DEFAULT_HANG_MS = 10_000;
const HEALTHY_MS = 60_000;
const STOP_WAIT_MS = 2_000;
const DRAIN_MS = 30_000;
/** How long a call waits for a server that is restarting before it gets a 503. */
const CALL_WAITS_MS = 3_000;

function backoff(crashes: number): number {
  return Math.min(30_000, 250 * 2 ** Math.max(0, crashes - 1));
}

type Head = Extract<FromWorker, { type: "head" }>;

/** One worker thread and the calls it has open. */
class Thread {
  readonly worker: Worker;
  state: "starting" | "ready" | "failed" | "stopping" | "gone" = "starting";
  readonly ready: Promise<boolean>;
  failure: ServerProblem | null = null;
  readyAt = 0;
  private settle!: (ok: boolean) => void;
  private heads = new Map<number, { resolve(head: Head): void; fail(status: number, message: string): void }>();
  private pulls = new Map<number, { controller: ReadableStreamDefaultController<Uint8Array>; done(): void }>();
  private open = new Set<number>();
  /** What each open call asked for, such as `GET /api/items`, to name it if it fails. */
  private asked = new Map<number, string>();
  private idleWaiters: (() => void)[] = [];
  private stoppedWaiter: (() => void) | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private lastPong = 0;
  private pings = 0;
  private static ids = 0;

  constructor(
    private readonly options: RunnerOptions,
    private readonly gone: (thread: Thread, why: "crashed" | "hung") => void,
  ) {
    this.ready = new Promise((resolve) => (this.settle = resolve));
    // A small heap: an app's server answers one person, and this took about 15 MB off the peak
    // of 200 writes in a row, with no change in how long a call took.
    this.worker = new Worker(options.worker ?? new URL("./worker.ts", import.meta.url), { name: `coral ${options.app.id}`, smol: true });
    this.worker.addEventListener("message", (event) => this.receive((event as MessageEvent<FromWorker>).data));
    this.worker.addEventListener("error", (event) => {
      const message = (event as ErrorEvent).message || "The app's server thread failed.";
      if (this.state === "starting") this.fail({ message });
      else options.onLog?.("error", message);
    });
    this.worker.addEventListener("close", (event) => this.closed((event as CloseEvent).code));
    this.post({ type: "start", entry: options.entry, app: options.app, folder: options.folder, data: options.data });
  }

  get busy(): number {
    return this.open.size;
  }

  private post(message: ToWorker, transfer: Transferable[] = []): boolean {
    if (this.state === "gone") return false;
    try {
      this.worker.postMessage(message, transfer);
      return true;
    } catch {
      return false;
    }
  }

  private fail(problem: ServerProblem): void {
    this.failure = problem;
    this.state = "failed";
    this.settle(false);
    this.end();
  }

  private receive(m: FromWorker): void {
    switch (m.type) {
      case "ready":
        this.state = "ready";
        this.readyAt = Date.now();
        this.settle(true);
        break;
      case "failed":
        this.fail({ message: m.message, detail: m.stack });
        break;
      case "head": {
        const head = this.heads.get(m.id);
        this.heads.delete(m.id);
        if (head) head.resolve(m);
        else this.post({ type: "abort", id: m.id });
        break;
      }
      case "chunk": {
        const pull = this.pulls.get(m.id);
        this.pulls.delete(m.id);
        if (!pull) break;
        try {
          pull.controller.enqueue(m.bytes);
        } catch {
          // the reader left
        }
        pull.done();
        break;
      }
      case "end": {
        const pull = this.pulls.get(m.id);
        this.pulls.delete(m.id);
        this.finish(m.id);
        if (!pull) break;
        try {
          pull.controller.close();
        } catch {
          // the reader left
        }
        pull.done();
        break;
      }
      case "error": {
        const head = this.heads.get(m.id);
        const pull = this.pulls.get(m.id);
        this.heads.delete(m.id);
        this.pulls.delete(m.id);
        const asked = this.asked.get(m.id);
        this.finish(m.id);
        this.options.onLog?.("error", `${asked ?? "A call"} failed: ${m.message}`, m.stack);
        if (head) head.fail(500, m.message);
        if (pull) {
          pull.controller.error(new Error(m.message));
          pull.done();
        }
        break;
      }
      case "log":
        this.options.onLog?.(m.level, m.text);
        break;
      case "changed":
        this.options.onChanged?.();
        break;
      case "host":
        void this.answer(m);
        break;
      case "pong":
        this.lastPong = Date.now();
        break;
      case "stopped":
        this.stoppedWaiter?.();
        break;
    }
  }

  private async answer(m: Extract<FromWorker, { type: "host" }>): Promise<void> {
    const host = this.options.host;
    const fn = host && Object.hasOwn(host, m.name) ? host[m.name] : undefined;
    if (!fn) {
      this.post({ type: "answer", id: m.id, ok: false, message: m.name === "post" ? "There is no Sponge here to post to." : `This host has no ${m.name}.` });
      return;
    }
    try {
      const value = await fn(m.input, { app: this.options.app, caller: m.caller });
      if (!this.post({ type: "answer", id: m.id, ok: true, value: value ?? null })) this.post({ type: "answer", id: m.id, ok: false, message: `${m.name} answered with something that can't be sent.` });
    } catch (error) {
      this.post({ type: "answer", id: m.id, ok: false, message: messageOf(error) });
    }
  }

  /** Send a call and wait for the answer's head. */
  call(input: ServerCall, url: string): Promise<Response> {
    const id = ++Thread.ids;
    this.open.add(id);
    this.asked.set(id, `${input.method} ${input.path}`);
    this.watch();
    return new Promise<Response>((resolve) => {
      const left = () => {
        if (!this.open.has(id)) return;
        this.heads.delete(id);
        this.post({ type: "abort", id });
        this.finish(id);
        resolve(new Response(null, { status: 499 }));
      };
      this.heads.set(id, {
        resolve: (head) => {
          input.signal?.removeEventListener("abort", left);
          resolve(this.response(id, head, input.signal));
        },
        fail: (status, message) => {
          input.signal?.removeEventListener("abort", left);
          resolve(jsonResponse({ error: message }, status));
        },
      });
      if (input.signal?.aborted) return left();
      input.signal?.addEventListener("abort", left, { once: true });
      const sent = this.post(
        { type: "request", id, method: input.method, url, path: input.path, headers: [...input.headers], body: input.body, caller: input.caller },
        input.body ? [input.body] : [],
      );
      if (!sent) {
        this.heads.delete(id);
        this.finish(id);
        resolve(jsonResponse({ error: "The app's server stopped." }, 503));
      }
    });
  }

  private response(id: number, head: Head, signal?: AbortSignal): Response {
    const init = { status: head.status, statusText: head.statusText, headers: head.headers };
    if (!head.body) {
      this.finish(id);
      return new Response(null, init);
    }
    const stop = () => {
      this.post({ type: "abort", id });
      const pull = this.pulls.get(id);
      this.pulls.delete(id);
      this.finish(id);
      pull?.done();
    };
    signal?.addEventListener("abort", stop, { once: true });
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) =>
        new Promise<void>((done) => {
          if (!this.open.has(id)) {
            controller.error(new Error("The app's server stopped."));
            return done();
          }
          this.pulls.set(id, { controller, done });
          if (!this.post({ type: "pull", id })) {
            this.pulls.delete(id);
            controller.error(new Error("The app's server stopped."));
            done();
          }
        }),
      cancel: stop,
    });
    return new Response(body, init);
  }

  private finish(id: number): void {
    this.asked.delete(id);
    if (!this.open.delete(id)) return;
    if (this.open.size === 0) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  /** While calls are open, the thread must answer a ping; one that does not is stuck. */
  private watch(): void {
    if (this.pingTimer || this.state !== "ready") return;
    const hangMs = this.options.hangMs ?? DEFAULT_HANG_MS;
    this.lastPong = Date.now();
    this.pingTimer = setInterval(() => {
      if (this.open.size === 0) {
        clearInterval(this.pingTimer);
        this.pingTimer = undefined;
        return;
      }
      if (Date.now() - this.lastPong > hangMs) {
        this.kill(503, `The app's server held its thread for over ${Math.round(hangMs / 100) / 10} seconds, so it was restarted.`);
        this.gone(this, "hung");
        return;
      }
      this.post({ type: "ping", n: ++this.pings });
    }, Math.max(50, Math.min(2_000, hangMs / 4)));
    this.pingTimer.unref?.();
  }

  /** Wait until no call is open, or `ms` passes. */
  idle(ms: number): Promise<void> {
    if (this.open.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private closed(code: number): void {
    if (this.state === "gone") return;
    if (this.state === "starting") {
      this.fail({ message: `The app's server thread ended while starting (exit code ${code}).` });
      return;
    }
    const expected = this.state === "stopping" || this.state === "failed";
    this.kill(502, `The app's server stopped (exit code ${code}).`);
    if (!expected) this.gone(this, "crashed");
  }

  /** End the thread now and answer what it had open. */
  kill(status: number, message: string): void {
    if (this.state === "gone") return;
    if (this.state === "starting") this.settle(false);
    this.state = "gone";
    this.end();
    for (const head of this.heads.values()) head.fail(status, message);
    for (const pull of this.pulls.values()) {
      try {
        pull.controller.error(new Error(message));
      } catch {
        // the reader left
      }
      pull.done();
    }
    this.heads.clear();
    this.pulls.clear();
    for (const id of [...this.open]) this.finish(id);
  }

  private end(): void {
    clearInterval(this.pingTimer);
    this.pingTimer = undefined;
    try {
      this.worker.terminate();
    } catch {
      // ended already
    }
  }

  /** Let the app close, then end the thread. */
  async stop(): Promise<void> {
    if (this.state === "gone") return;
    if (this.state === "failed") {
      this.state = "gone";
      return;
    }
    if (this.state === "starting") await Promise.race([this.ready, new Promise((resolve) => setTimeout(resolve, STOP_WAIT_MS))]);
    if (this.state !== "ready") return this.kill(503, "The app closed.");
    this.state = "stopping";
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, STOP_WAIT_MS);
      this.stoppedWaiter = () => {
        clearTimeout(timer);
        resolve();
      };
      if (!this.post({ type: "stop" })) resolve();
    });
    this.kill(503, "The app closed.");
  }
}

/** An app's server, kept running. */
export class AppRunner {
  private thread: Thread | null = null;
  private failure: ServerProblem | null = null;
  private crashes = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private restartAt = 0;
  private waiters: (() => void)[] = [];
  private draining = new Set<Thread>();
  private stopped = false;

  constructor(private options: RunnerOptions) {}

  /** Start the server, and wait until it runs or fails to load. Returns its problem, if any. */
  async start(): Promise<ServerProblem | null> {
    const thread = this.spawn();
    await thread.ready;
    return this.failure;
  }

  /** Start fresh code after an edit. Calls open on the old thread finish there. */
  restart(options?: Partial<RunnerOptions>): Promise<ServerProblem | null> {
    if (options) this.options = { ...this.options, ...options };
    this.crashes = 0;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    return this.start();
  }

  /** The current problem: a load error, a crash or a hang. */
  get problem(): ServerProblem | null {
    return this.failure;
  }

  private spawn(): Thread {
    const thread = new Thread(this.options, (gone, why) => this.lost(gone, why));
    const previous = this.thread;
    this.thread = thread;
    if (previous) void this.drain(previous);
    void thread.ready.then((ok) => {
      if (this.thread !== thread) return;
      this.setProblem(ok ? null : (thread.failure ?? { message: "The app's server did not start." }));
      for (const resolve of this.waiters.splice(0)) resolve();
    });
    return thread;
  }

  private setProblem(problem: ServerProblem | null): void {
    const before = JSON.stringify(this.failure);
    this.failure = problem;
    if (JSON.stringify(problem) !== before) this.options.onProblem?.(problem);
  }

  private async drain(thread: Thread): Promise<void> {
    this.draining.add(thread);
    await thread.idle(DRAIN_MS);
    await thread.stop();
    this.draining.delete(thread);
  }

  private lost(thread: Thread, why: "crashed" | "hung"): void {
    this.draining.delete(thread);
    if (thread !== this.thread || this.stopped) return;
    this.thread = null;
    if (Date.now() - thread.readyAt > HEALTHY_MS) this.crashes = 0;
    this.crashes++;
    const delay = backoff(this.crashes);
    const message = why === "hung" ? `The app's server held its thread for too long and was stopped; it starts again in ${seconds(delay)}.` : `The app's server crashed; it starts again in ${seconds(delay)}.`;
    this.setProblem({ message });
    this.restartAt = Date.now() + delay;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.stopped && !this.thread) this.spawn();
    }, delay);
  }

  /** The thread to send a call to, or why there is none. */
  private async ready(): Promise<Thread | string> {
    for (let tries = 0; tries < 4; tries++) {
      if (this.stopped) return "The app is closing.";
      const thread = this.thread;
      if (!thread) {
        if (this.restartAt - Date.now() > CALL_WAITS_MS) return this.failure?.message ?? "The app's server is restarting.";
        await new Promise<void>((resolve) => this.waiters.push(resolve));
        continue;
      }
      const ok = await thread.ready;
      if (thread !== this.thread) continue;
      if (ok && thread.state === "ready") return thread;
      return `${this.options.app.name} could not start: ${thread.failure?.message ?? "unknown error"}`;
    }
    return "The app's server is restarting.";
  }

  /** Send a call to the app's server. Always answers: a problem comes back as a JSON error. */
  async call(input: ServerCall): Promise<Response> {
    const thread = await this.ready();
    if (typeof thread === "string") return jsonResponse({ error: thread }, 503);
    return thread.call(input, `http://${this.options.app.id}.localhost${input.path}${input.search}`);
  }

  /** Close the app: let its server close its stores, then end its threads. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    for (const resolve of this.waiters.splice(0)) resolve();
    const threads = [this.thread, ...this.draining].filter((t): t is Thread => t !== null);
    this.thread = null;
    await Promise.all(threads.map((t) => t.stop()));
  }
}

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${Math.round(ms / 100) / 10} s`;
}
