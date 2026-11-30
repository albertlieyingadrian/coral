/** Builds the reading-list page into `dist/`. Run on its own with `bun src/build.ts`. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

export async function buildUi(out = join(ROOT, "dist")): Promise<string> {
  mkdirSync(out, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(ROOT, "ui", "main.tsx")],
    outdir: out,
    target: "browser",
    minify: true,
    naming: { entry: "app.[ext]", asset: "[name].[ext]" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!result.success) throw new AggregateError(result.logs, "The page did not build");
  writeFileSync(
    join(out, "index.html"),
    `<!doctype html>
<html lang="en" class="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="dark">
<title>Links</title>
<link rel="stylesheet" href="app.css">
<script type="module" src="app.js"></script>
</head>
<body><div id="root"></div></body>
</html>
`,
  );
  return out;
}

if (import.meta.main) console.log(await buildUi());
