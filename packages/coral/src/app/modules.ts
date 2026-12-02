/**
 * The modules every app page can import, served under `coral/`: React, React DOM, the UI kit, the
 * page runtime and the design tokens. Each is one ES module, and the page's import map points the
 * usual names at them, so every app shares one copy of React and a page loads in a few milliseconds.
 *
 * A program built for release carries these ready-made (see apps/sponge/src/build.ts). Run from
 * source, the runtime builds them on first use.
 */
import type { BunPlugin } from "bun";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/** File name under `coral/` → its text. */
export type RuntimeModules = Readonly<Record<string, string>>;

/** The names a page imports, and the module under `coral/` that answers each. */
export const IMPORTS: Readonly<Record<string, string>> = {
  react: "react.js",
  "react/jsx-runtime": "jsx-runtime.js",
  "react-dom": "react-dom.js",
  "react-dom/client": "react-dom-client.js",
  "@hraness/coral/ui": "ui.js",
  "@hraness/coral/page": "page.js",
};

/** What a page's own build leaves to the import map. */
export const EXTERNAL = Object.keys(IMPORTS);

/**
 * What each module under `coral/` imports in turn. A page's head names every module it needs, so
 * the browser asks for them together instead of finding each one only after the one before it.
 */
export const NEEDS: Readonly<Record<string, readonly string[]>> = {
  "react.js": [],
  "jsx-runtime.js": [],
  "react-dom.js": ["react.js"],
  "react-dom-client.js": ["react.js", "react-dom.js"],
  "ui.js": ["react.js", "jsx-runtime.js"],
  "live.js": [],
  "page.js": ["react.js", "live.js"],
  "mount.js": ["react.js", "react-dom-client.js", "live.js"],
};

/** The modules under `coral/` a built page loads before it runs: mount.js, those its code imports, and what they import. */
export function startModules(imported: Iterable<string>): string[] {
  const out = new Set<string>();
  const add = (file: string) => {
    if (out.has(file)) return;
    out.add(file);
    for (const next of NEEDS[file] ?? []) add(next);
  };
  add("mount.js");
  for (const name of imported) if (Object.hasOwn(IMPORTS, name)) add(IMPORTS[name]!);
  return [...out];
}

const here = createRequire(import.meta.url);
const VIRTUAL = "/coral-runtime/";

function exportNames(id: string): string[] {
  return Object.keys(here(id) as object)
    .filter((name) => /^[A-Za-z_$][\w$]*$/.test(name) && name !== "default")
    .sort();
}

/** Leave exactly these names to the page, resolve every other package from where it is imported, and keep `./live.js` for the served one. */
function runtimePlugin(external: string[]): BunPlugin {
  return {
    name: "coral-runtime",
    setup(build) {
      build.onResolve({ filter: /^\.\/live\.(js|ts)$/ }, () => ({ path: "./live.js", external: true }));
      build.onResolve({ filter: /^[^./]/ }, (args) => {
        if (external.includes(args.path)) return { path: args.path, external: true };
        const from = args.importer && !args.importer.startsWith(VIRTUAL) ? createRequire(args.importer) : here;
        return { path: from.resolve(args.path) };
      });
    },
  };
}

function reexport(id: string): string {
  return `import * as M from ${JSON.stringify(id)};\nexport default M;\nexport const { ${exportNames(id).join(", ")} } = M;\n`;
}

async function bundle(entry: string, external: string[], source?: string): Promise<string> {
  const result = await Bun.build({
    entrypoints: [entry],
    files: source === undefined ? undefined : { [entry]: source },
    target: "browser",
    format: "esm",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    jsx: { runtime: "automatic", importSource: "react", development: false },
    plugins: [runtimePlugin(external)],
    throw: false,
  });
  const out = result.outputs.find((o) => o.kind === "entry-point");
  if (!result.success || !out) throw new Error(`Building ${entry} for app pages failed:\n${result.logs.map(String).join("\n")}`);
  return out.text();
}

/** Build the page runtime from the installed React and coral's sources. */
export async function buildRuntimeModules(): Promise<RuntimeModules> {
  const browser = (name: string) => here.resolve(`./browser/${name}`);
  const [react, jsx, dom, client, ui, live, page, mount] = await Promise.all([
    bundle(`${VIRTUAL}react.ts`, [], reexport("react")),
    bundle(`${VIRTUAL}jsx-runtime.ts`, ["react"], `export { jsx, jsxs, Fragment } from "react/jsx-runtime";\n`),
    bundle(`${VIRTUAL}react-dom.ts`, ["react"], reexport("react-dom")),
    bundle(`${VIRTUAL}react-dom-client.ts`, ["react", "react-dom"], reexport("react-dom/client")),
    bundle(here.resolve("../../ui/index.tsx"), ["react", "react/jsx-runtime"]),
    bundle(browser("live.ts"), []),
    bundle(browser("page.ts"), ["react"]),
    bundle(browser("mount.ts"), ["react", "react-dom/client"]),
  ]);
  return {
    "react.js": react,
    "jsx-runtime.js": jsx,
    "react-dom.js": dom,
    "react-dom-client.js": client,
    "ui.js": ui,
    "live.js": live,
    "page.js": page,
    "mount.js": mount,
    "tokens.css": readFileSync(here.resolve("../../ui/tokens.css"), "utf8"),
  };
}

let built: Promise<RuntimeModules> | undefined;

/** The runtime built once per process. */
export function runtimeModules(): Promise<RuntimeModules> {
  built ??= buildRuntimeModules().catch((error: unknown) => {
    built = undefined;
    throw error;
  });
  return built;
}
