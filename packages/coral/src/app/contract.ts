/**
 * The Coral app contract: what an app's folder holds, and what its server receives.
 *
 *   checklist/
 *     coral.json   { "name": "Checklist", "icon": "checklist", "api": 1 }
 *     server.ts    export default (coral) => ({ api(request, path, call) { … } })   (optional)
 *     index.html   or ui/main.tsx
 *
 * An app's id is its folder's name, so a copy of the folder is a new app with data of its own.
 * Its data lives outside the folder, so an agent can edit, copy or replace the code without
 * touching it.
 *
 * Server code imports only what it brings, `bun:` modules and `node:` modules. Everything else
 * it gets from the runtime, as the `coral` argument. Type imports are fine: they leave no trace.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Migration } from "../sqlite.ts";

export type { Migration };

/**
 * The newest contract this runtime serves. It goes up only when an app written for the one before
 * would break. An app that asks for a newer one is refused, and older ones keep working.
 */
export const API_VERSION = 1;

/** What `coral.json` says. */
export interface Manifest {
  /** Shown on the app's tab, up to 60 characters. */
  name: string;
  /** An SF Symbol name for the tab, such as `checklist` or `square.grid.2x2`. */
  icon: string;
  /** The contract the app was written for. */
  api: number;
  /** One sentence for the app list, up to 200 characters. */
  description?: string;
}

/** An app as the runtime knows it. */
export interface AppInfo extends Manifest {
  /** The folder's name. */
  id: string;
}

/** Who made a call: the person in the app's page, or an agent or person through `oh-sponge app call`. */
export interface Caller {
  kind: "human" | "agent";
  via: "page" | "command";
  /** The program an agent runs in, such as `claude-code` or `codex`. */
  app?: string;
  /** The agent's session id, when its program says. */
  session?: string;
  /** The OH session the call came from, when OH started it. */
  ohSession?: string;
}

/** What the runtime knows about one call. */
export interface Call {
  /**
   * Who called. It says who to credit, and it is no lock: any program the person runs can call an
   * app, as the person.
   */
  caller: Caller;
  url: URL;
}

type Answer = Response | null | undefined;

/** What an app's `server.ts` returns. */
export interface CoralApp {
  /**
   * Answer a call to `/api/…`. `path` starts at the app, such as `/api/items`. Return nothing for
   * a 404. A call may not hold the server's thread for more than 10 seconds; the runtime restarts
   * a server that does.
   */
  api?(request: Request, path: string, call: Call): Answer | Promise<Answer>;
  /** Called before the server stops, after an edit or when the app closes. Stores close by themselves. */
  close?(): void | Promise<void>;
}

/** What the runtime gives an app's server. */
export interface Coral {
  /** The contract this runtime serves. */
  readonly api: number;
  readonly app: AppInfo & {
    /** The app's folder: its code. */
    folder: string;
    /** A private folder for the app's data, outside its code. The store is in it. */
    data: string;
  };
  /**
   * The app's private SQLite store, made and upgraded on the first call. Migrations are numbered
   * from 1 and each runs once; before one runs on a store that has data, a copy is kept next to it.
   * A store written by a newer version of the app is refused. Where this program may only read
   * (an agent's sandbox), the store opens to read and writes fail.
   *
   * An app that wants more than one store names each: `coral.store(migrations, "cache")`. The
   * default is `store`, kept as `store.sqlite` in the data folder.
   */
  store(migrations: Migration[], name?: string): Database;
  /** The time. */
  now(): Date;
  /**
   * Tell the app's open pages that its data changed, so they read it again. A call that writes to
   * a store tells them by itself; call this after a write made outside a call, such as on a timer.
   */
  changed(): void;
  /**
   * Put something in front of the person: it shows in Sponge under For you, and agents find it
   * with `oh-sponge posts`. Give it a `name` to keep one post current instead of adding more. It is
   * credited to whoever made the call that posts it, or to the app outside a call. Throws where
   * there is no Sponge to post to.
   */
  post(post: AppPost): Promise<Posted>;
  /** Markdown as HTML that is safe to put in the page: raw HTML in it is shown as text. */
  markdown(text: string): string;
  /** A JSON response. */
  json(value: unknown, init?: number | ResponseInit): Response;
}

/** What `coral.post` puts in Sponge: a title, and one of an address, Markdown or a page. */
export interface AppPost {
  /** Up to 120 characters. */
  title: string;
  /** Why the person should look, in a sentence or two: up to 500 characters. */
  why?: string;
  /** A web address. */
  url?: string;
  /** Markdown, shown as a page. */
  markdown?: string;
  /** A page of HTML, shown with scripts off. */
  html?: string;
  /** Posting again with the same name adds a version of the same post. Lowercase letters, digits, dots, dashes and underscores. */
  name?: string;
  /** Ask OH to show it now. Keep this for what the person asked to see. */
  open?: boolean;
}

export interface Posted {
  /** The post's id. */
  id: string;
  /** Sponge returns a stable thread and a link to show the person, ready to paste as Markdown. */
  thread?: string;
  link?: string;
  markdown?: string;
  /** The store could not be written here, so Sponge applies the post the next time it runs where it can. */
  handedIn: boolean;
}

/** What an app's host does for it, by name, such as `post`. Each gets the app's input and who made the call it came from. */
export type HostFunctions = Readonly<Record<string, (input: unknown, context: HostContext) => unknown>>;

export interface HostContext {
  app: AppInfo;
  /** Who made the call that asked, or null when the app asked outside a call. */
  caller: Caller | null;
}

/** The default export of `server.ts`. */
export type AppMain = (coral: Coral) => CoralApp | Promise<CoralApp>;

/** Something about an app that stops it from running, said so the person or agent can fix it. */
export class AppError extends Error {
  override name = "AppError";
}

/** A folder name that can be an app's id: lowercase letters, digits and dashes. */
export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ICON_PATTERN = /^[a-z0-9]+(?:\.[a-z0-9]+)*$/;
const MANIFEST_BYTES = 16_384;

/** The files that start a page, in the order they are looked for. */
export const PAGE_ENTRIES = ["index.html", "ui/main.tsx", "ui/main.ts", "ui/main.jsx", "ui/main.js"] as const;
/** The files that start a server, in the order they are looked for. */
export const SERVER_ENTRIES = ["server.ts", "server.js"] as const;

/** A regular file in the folder, never a link. */
function fileIn(folder: string, rel: string): string | null {
  const path = join(folder, rel);
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isFile() ? path : null;
}

export const pageEntry = (folder: string): string | null => PAGE_ENTRIES.find((e) => fileIn(folder, e)) ?? null;
export const serverEntry = (folder: string): string | null => SERVER_ENTRIES.find((e) => fileIn(folder, e)) ?? null;

/** Fields of `coral.json` this runtime does not know. They are ignored; `oh-sponge app check` lists them. */
export function unknownFields(folder: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(folder, "coral.json"), "utf8")) as Record<string, unknown>;
    return Object.keys(raw).filter((k) => !["name", "icon", "api", "description", "$schema"].includes(k));
  } catch {
    return [];
  }
}

/** Read an app's folder: its id and `coral.json`. Throws AppError saying what to fix. */
export function readApp(folder: string): AppInfo {
  const st = lstatSync(folder, { throwIfNoEntry: false });
  if (!st) throw new AppError(`There is no folder at ${folder}.`);
  if (st.isSymbolicLink()) throw new AppError(`${folder} is a link. An app is a folder of its own.`);
  if (!st.isDirectory()) throw new AppError(`${folder} is not a folder.`);
  const id = basename(folder);
  if (!ID_PATTERN.test(id)) throw new AppError(`An app's folder name is its id, so it takes lowercase letters, digits and dashes, such as "checklist". Rename "${id}".`);
  const path = join(folder, "coral.json");
  const mst = lstatSync(path, { throwIfNoEntry: false });
  if (!mst) throw new AppError(`${id} has no coral.json. Add one: { "name": "…", "icon": "app", "api": ${API_VERSION} }`);
  if (!mst.isFile()) throw new AppError(`${id}'s coral.json is not a file.`);
  if (mst.size > MANIFEST_BYTES) throw new AppError(`${id}'s coral.json is over ${MANIFEST_BYTES / 1024} KB.`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AppError(`${id}'s coral.json is not JSON: ${(error as Error).message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AppError(`${id}'s coral.json must hold an object.`);
  const m = raw as Record<string, unknown>;
  const name = typeof m.name === "string" ? m.name.trim() : "";
  if (!name || name.length > 60 || /[\u0000-\u001f\u007f]/.test(name)) throw new AppError(`${id}'s coral.json needs "name": the tab's title, up to 60 characters.`);
  const icon = m.icon === undefined ? "app" : m.icon;
  if (typeof icon !== "string" || !ICON_PATTERN.test(icon) || icon.length > 60) throw new AppError(`${id}'s "icon" must be an SF Symbol name, such as "checklist".`);
  const api = m.api;
  if (typeof api !== "number" || !Number.isInteger(api) || api < 1) throw new AppError(`${id}'s coral.json needs "api": ${API_VERSION}, the contract it was written for.`);
  if (api > API_VERSION) throw new AppError(`${id} was written for a newer OH: it asks for api ${api}, and this one serves up to ${API_VERSION}. Update OH to run it.`);
  const description = m.description;
  if (description !== undefined && (typeof description !== "string" || description.length > 200)) throw new AppError(`${id}'s "description" must be one sentence, up to 200 characters.`);
  if (!pageEntry(folder) && !serverEntry(folder)) throw new AppError(`${id} has neither a page nor a server. Add index.html, or ui/main.tsx, or server.ts.`);
  return { id, name, icon, api, ...(description ? { description: description.trim() } : {}) };
}

/**
 * Where an app keeps its data. An app in the apps folder keeps it under its id, so it survives
 * edits and replacements of its code. An app anywhere else, such as one an agent is writing in a
 * repository, keeps it apart, so it never reads or upgrades an installed app's data.
 */
export function dataFolder(folder: string, id: string, dataRoot: string, appsRoot?: string): string {
  const real = realpathSync(folder);
  const root = appsRoot && existsSync(appsRoot) ? realpathSync(appsRoot) : null;
  if (root && dirname(real) === root) return join(dataRoot, id);
  return join(dataRoot, `${id}-${createHash("sha256").update(real).digest("hex").slice(0, 8)}`);
}
