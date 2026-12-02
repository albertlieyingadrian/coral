/**
 * What an app's server may import: bun: and node: modules, and files in its own folder.
 *
 * The server's imports are read before any of its code runs. A package is refused by name, so
 * nothing comes from npm, and neither does a package from a node_modules folder that happens to
 * sit above an app being worked on elsewhere: that app would break once copied into the apps
 * folder. Imports the code doesn't use, and `import type`, are left out, as the runtime leaves
 * them out. An import whose name is worked out as the code runs can't be read ahead; it fails
 * then, since there is nowhere to find a package.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, relative, resolve, sep } from "node:path";
import { AppError } from "./contract.ts";

const LOADERS: Record<string, "ts" | "tsx" | "js" | "jsx"> = { ".ts": "ts", ".mts": "ts", ".cts": "ts", ".tsx": "tsx", ".js": "js", ".mjs": "js", ".cjs": "js", ".jsx": "jsx" };
/** How an import written without its extension finds its file, as the runtime looks. */
const ENDINGS = ["", ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
/** Past this many files, the rest are left to the runtime. */
const MAX_FILES = 2000;

/** The folder as written and as it really is: on macOS /var is /private/var. */
export function rootsOf(folder: string): string[] {
  let real = resolve(folder);
  try {
    real = realpathSync(folder);
  } catch {
    // gone already
  }
  return [...new Set([resolve(folder), real])];
}

/** A path inside the folder, relative to it; "" for one outside. */
export function shortPath(roots: string[], path: string): string {
  const abs = resolve(path);
  for (const r of roots) if (abs.startsWith(r + sep)) return relative(r, abs);
  return "";
}

/** Where `spec` is first written in `source` as a quoted string, as `:line:column`; "" if it isn't. */
export function importPlace(source: string, spec: string): string {
  const i = [`"${spec}"`, `'${spec}'`, `\`${spec}\``]
    .map((q) => source.indexOf(q))
    .filter((n) => n >= 0)
    .sort((a, b) => a - b)[0];
  if (i === undefined) return "";
  const before = source.slice(0, i).split("\n");
  return `:${before.length}:${before.at(-1)!.length + 1}`;
}

function existing(path: string): string | null {
  for (const end of ENDINGS) {
    try {
      if (statSync(path + end).isFile()) return realpathSync(path + end);
    } catch {
      // try the next
    }
  }
  return null;
}

/** Throw an AppError naming the first import a server may not make, with its file, line and column. */
export function checkServerImports(entry: string, folder: string): void {
  const roots = rootsOf(folder);
  const inside = (path: string) => roots.some((r) => path === r || path.startsWith(r + sep));
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length && seen.size < MAX_FILES) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const loader = LOADERS[extname(file)];
    if (!loader) continue;
    let source: string;
    let found: { path: string }[];
    try {
      source = readFileSync(file, "utf8");
      found = new Bun.Transpiler({ loader, trimUnusedImports: true }).scanImports(source);
    } catch {
      // A file that can't be read or parsed: the runtime says what is wrong, and where.
      continue;
    }
    const at = (spec: string) => `${shortPath(roots, file) || file}${importPlace(source, spec)}`;
    for (const { path: spec } of found) {
      if (spec === "bun" || spec.startsWith("bun:") || isBuiltin(spec)) continue;
      if (spec.startsWith(".") || spec.startsWith("/")) {
        const target = resolve(dirname(file), spec);
        const real = existing(target);
        if (!inside(target) || (real && !inside(real)))
          throw new AppError(`${at(spec)}: "${spec}" is outside the app's folder. A server imports files in its own folder, so a copy of the folder works on its own.`);
        if (real) queue.push(real);
        continue;
      }
      if (/^@hraness\/coral(?:\/|$)/.test(spec))
        throw new AppError(`${at(spec)}: a server takes only types from "${spec}": write \`import type\`. What it does comes as the \`coral\` its default function receives.`);
      throw new AppError(`${at(spec)}: "${spec}" is not something a server can import. A server imports bun: and node: modules and files in its own folder; nothing is installed from npm.`);
    }
  }
}
