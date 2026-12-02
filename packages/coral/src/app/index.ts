/**
 * `@hraness/coral/app`: the runtime for Coral apps. An app is a folder with a coral.json, a page
 * (index.html or ui/main.tsx) and, if it needs one, a server (server.ts). apps/sponge/APPS.md is the
 * guide for writing one, examples/checklist a whole app with its test, and
 * docs/rfc/0002-panel-and-apps.md why it works this way.
 */
export { API_VERSION, AppError, ID_PATTERN, PAGE_ENTRIES, SERVER_ENTRIES, dataFolder, pageEntry, readApp, serverEntry, unknownFields } from "./contract.ts";
export type { AppInfo, AppMain, AppPost, Call, Caller, Coral, CoralApp, HostContext, HostFunctions, Manifest, Migration, Posted } from "./contract.ts";
export { serveApp } from "./serve-app.ts";
export type { AppEvent, Problem, ServeAppOptions, ServedApp } from "./serve-app.ts";
export { callApp } from "./call.ts";
export type { CallInput, CallOptions, CallResult } from "./call.ts";
export { checkApp } from "./check.ts";
export type { CheckOptions, CheckReport } from "./check.ts";
export { readLog } from "./log.ts";
export type { LogEntry, ProblemSource } from "./log.ts";
export { EXTERNAL, IMPORTS, buildRuntimeModules, runtimeModules } from "./modules.ts";
export type { RuntimeModules } from "./modules.ts";
export { safeMarkdown } from "./markdown.ts";
export type { Level } from "./protocol.ts";
export type { ServerProblem } from "./runner.ts";
