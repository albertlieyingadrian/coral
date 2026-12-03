import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeEntities } from "@hraness/coral/markdown";
import { fileType, type PostView } from "./posts.ts";

const limit = 96 * 1024;
const compact = (s: string, length = 420) => s.replace(/\s+/g, " ").trim().slice(0, length).replace(/[\uD800-\uDBFF]$/, "").replace(/[\uD800-\uDFFF]/gu, "\uFFFD");

/** Read the opening of the posted entry, without running a page, contacting its server, or syncing a file. */
export async function postPreview(post: PostView, folder: string | null) {
  const file = post.files.find((f) => f.path === post.entry) ?? post.files[0];
  const type = file && fileType(file.path)?.type;
  let excerpt = "";
  if (folder && file && type && ["text/html", "text/markdown", "text/plain", "text/csv"].includes(type)) {
    try {
      const parts = file.path.split("/");
      if (parts.some((part) => !part || part === "." || part === "..")) throw new Error("Invalid file name");
      let dir = folder;
      if (!(await lstat(dirname(dir))).isDirectory() || !(await lstat(dir)).isDirectory()) throw new Error("Missing post");
      for (const part of parts.slice(0, -1)) {
        dir = join(dir, part);
        if (!(await lstat(dir)).isDirectory()) throw new Error("Missing folder");
      }
      const fd = await open(join(dir, parts.at(-1)!), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await fd.stat();
        if (stat.isFile() && stat.size === file.bytes) {
          const buffer = Buffer.alloc(Math.min(limit, stat.size));
          const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
          const text = buffer.toString("utf8", 0, bytesRead);
          excerpt = type === "text/html" || type === "text/markdown"
            ? pageExcerpt(type === "text/markdown" ? Bun.markdown.html(text, { tagFilter: true }) : text, post.title)
            : compact(text);
        }
      } finally { await fd.close(); }
    } catch { /* A missing file still has its title and posting note. */ }
  }
  return {
    title: post.title, kind: post.kind, summary: compact(post.why || post.body || ""),
    excerpt, files: post.files.slice(0, 3).map((f) => f.path), fileCount: post.files.length,
  };
}

function pageExcerpt(html: string, title: string): string {
  const cleaned = new HTMLRewriter()
    .on("head,title,style,script,svg,template,nav,footer,noscript,[hidden]", { element(el) { el.remove(); } })
    .on("h1,h2,h3,p,li,td,div,br", { element(el) { el.before(" "); el.after(" "); } })
    .transform(html);
  const parts: string[] = [];
  new HTMLRewriter().onDocument({ text(chunk) { parts.push(chunk.text); } }).transform(cleaned);
  const text = compact(decodeEntities(parts.join("")).replaceAll("&nbsp;", " "), 1024);
  return compact(text === title || text.startsWith(title + " ") ? text.slice(title.length) : text);
}
