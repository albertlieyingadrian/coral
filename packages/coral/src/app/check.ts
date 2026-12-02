/**
 * Check an app without serving it, as `oh-sponge app check` does: its coral.json, that its server
 * loads, and that its page builds. The server runs against an empty store in a temporary folder,
 * so a check changes no data and also proves the app's migrations run from nothing.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pageEntry, readApp, serverEntry, unknownFields, type AppInfo, type HostFunctions } from "./contract.ts";
import type { ProblemSource } from "./log.ts";
import { AppRunner } from "./runner.ts";
import { buildPage } from "./serve-app.ts";
import { messageOf } from "./util.ts";

export interface CheckReport {
  app: AppInfo | null;
  /** The files that start its page and its server. */
  page: string | null;
  server: string | null;
  /** coral.json fields this runtime does not know; they are ignored. */
  unknown: string[];
  problems: { source: ProblemSource; message: string; detail?: string }[];
  /** What the server printed while it loaded. */
  output: string[];
  /** How long the server took to load and the page to build, in milliseconds. */
  serverMs?: number;
  pageMs?: number;
}

export interface CheckOptions {
  worker?: string | URL;
  hangMs?: number;
  host?: HostFunctions;
}

export async function checkApp(folderPath: string, options: CheckOptions = {}): Promise<CheckReport> {
  const folder = resolve(folderPath);
  const report: CheckReport = { app: null, page: null, server: null, unknown: [], problems: [], output: [] };
  try {
    report.app = readApp(folder);
  } catch (error) {
    report.problems.push({ source: "app", message: messageOf(error) });
    return report;
  }
  const app = report.app;
  report.unknown = unknownFields(folder);
  report.page = pageEntry(folder);
  report.server = serverEntry(folder);

  if (report.server) {
    const data = mkdtempSync(join(tmpdir(), `coral-check-${app.id}-`));
    const runner = new AppRunner({
      folder,
      entry: join(folder, report.server),
      app,
      data,
      worker: options.worker,
      hangMs: options.hangMs,
      host: options.host,
      onLog: (level, text) => {
        if (report.output.length < 50) report.output.push(level === "log" ? text : `${level}: ${text}`);
      },
    });
    const started = performance.now();
    try {
      const problem = await runner.start();
      report.serverMs = Math.round(performance.now() - started);
      if (problem) report.problems.push({ source: "server", message: problem.message, detail: problem.detail });
    } finally {
      await runner.stop();
      rmSync(data, { recursive: true, force: true });
    }
  }

  if (report.page?.endsWith(".html")) {
    try {
      const html = readFileSync(join(folder, report.page), "utf8");
      if (!/<(?:body|div|main|script|h1|p)\b/i.test(html)) report.problems.push({ source: "page", message: `${report.page} has nothing to show.` });
    } catch (error) {
      report.problems.push({ source: "page", message: messageOf(error) });
    }
  } else if (report.page) {
    const started = performance.now();
    const built = await buildPage(folder, report.page, "/check");
    report.pageMs = Math.round(performance.now() - started);
    if ("error" in built) report.problems.push({ source: "build", message: built.error, detail: built.detail });
  }
  return report;
}
