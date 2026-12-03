/**
 * Markdown as HTML that is safe to put in an app's page with `innerHTML`.
 *
 * The text is rendered with GitHub's flavor, then cleaned against an allow-list, the way GitHub
 * cleans a README: the HTML that Markdown makes, plus a few harmless tags people write by hand
 * (`<details>`, `<kbd>`, `<br>`), keep only harmless attributes. Scripts, styles, frames, forms and
 * anything that loads or runs something leave with their content. Links keep to web, mail and
 * relative addresses, and pictures to relative, web and `data:image/` ones.
 */

const KEEP = new Set(
  "a abbr b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img input ins kbd li mark ol p pre q s samp small span strong sub summary sup table tbody td tfoot th thead tr u ul".split(" "),
);
/** Removed along with everything in them. */
const DROP = new Set(
  "applet audio base button canvas dialog embed form frame frameset head iframe link math meta noembed noframes noscript object option portal script select source style svg template textarea title track video".split(" "),
);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

/** Decode the HTML character references an attribute may hold. */
export function decodeEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]{1,6});?/gi, (_, hex: string) => char(parseInt(hex, 16)))
    .replace(/&#(\d{1,7});?/g, (_, dec: string) => char(Number(dec)))
    .replace(/&(colon|tab|newline|amp|quot|apos|lt|gt);?/gi, (_, name: string) => ({ colon: ":", tab: "\t", newline: "\n", amp: "&", quot: '"', apos: "'", lt: "<", gt: ">" })[name.toLowerCase()] ?? "");
}

function char(code: number): string {
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

/** Navigation destinations understood by OH. */
const ohLink = /^oh-computer:\/\/(?:((?:board|sponge)\/post\/(?:[0-9a-f]{16}|n[0-9a-f]{15}))|workspace\/(?:agents|activity|settings|devices|board)|session\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/[a-zA-Z0-9_-]{1,128}\/[1-9][0-9]{0,18})$/;

/** Whether an address may stay: relative, or a scheme this kind of attribute allows. */
export function safeAddress(value: string, picture: boolean): boolean {
  const plain = decodeEntities(value).replace(/[\u0000- \u007f-\u009f]/g, "").toLowerCase();
  const scheme = /^([a-z][a-z0-9+.-]*):/.exec(plain)?.[1];
  if (!scheme) return true;
  if (picture) return scheme === "http" || scheme === "https" || plain.startsWith("data:image/");
  return scheme === "http" || scheme === "https" || scheme === "mailto" || ohLink.test(decodeEntities(value));
}

function allowed(tag: string, name: string, value: string): boolean {
  switch (name) {
    case "title":
    case "lang":
      return true;
    case "dir":
      return /^(ltr|rtl|auto)$/i.test(value);
    case "id":
      return HEADINGS.has(tag);
    case "class":
      return tag === "code" && /^language-[\w+#.-]{1,40}$/.test(value);
    case "href":
      return tag === "a" && safeAddress(value, false);
    case "src":
      return tag === "img" && safeAddress(value, true);
    case "alt":
    case "width":
    case "height":
      return tag === "img" && (name === "alt" || /^\d{1,5}$/.test(value));
    case "align":
      return (tag === "td" || tag === "th") && /^(left|center|right)$/i.test(value);
    case "style":
      return (tag === "td" || tag === "th") && /^text-align:\s*(left|center|right);?$/i.test(value.trim());
    case "start":
      return tag === "ol" && /^\d{1,9}$/.test(value);
    case "type":
      return tag === "input" && value.toLowerCase() === "checkbox";
    case "checked":
    case "disabled":
      return tag === "input";
    case "open":
      return tag === "details";
    default:
      return false;
  }
}

/** Clean HTML against the allow-list above. */
export function cleanHtml(html: string, snippet = false): string {
  return new HTMLRewriter()
    .on("*", {
      element(el) {
        const tag = el.tagName.toLowerCase();
        if (snippet && tag === "img") {
          el.replace(el.getAttribute("alt") ?? "");
          return;
        }
        if (DROP.has(tag) || (tag === "input" && el.getAttribute("type")?.toLowerCase() !== "checkbox")) {
          el.remove();
          return;
        }
        if (!KEEP.has(tag)) {
          el.removeAndKeepContent();
          return;
        }
        for (const [name, value] of [...el.attributes]) {
          if (snippet && name === "href" && tag === "a") {
            const address = decodeEntities(value);
            if (!/^https?:\/\/[^\s]+$/i.test(address) && !ohLink.test(address)) {
              el.removeAttribute(name);
            }
          } else if (!allowed(tag, name.toLowerCase(), value) || (snippet && name === "id")) {
            el.removeAttribute(name);
          }
        }
        if (snippet && tag === "a" && el.hasAttribute("href")) {
          el.setAttribute("target", "_blank");
          el.setAttribute("rel", "noopener noreferrer");
        }
        if (tag === "input") el.setAttribute("disabled", "");
      },
    })
    .onDocument({
      comments(comment) {
        comment.remove();
      },
      doctype() {},
    })
    .transform(html);
}

/** Render Markdown and clean it, so the HTML can go in a page as it is. */
export function safeMarkdown(text: string): string {
  return cleanHtml(Bun.markdown.html(String(text ?? ""), { autolinks: true, headings: { ids: true }, tagFilter: true }));
}

/** Notes and excerpts use the same Markdown renderer as posted files. Images are shown as alt text. */
export function snippetMarkdown(text: string | null | undefined): string | undefined {
  if (!text || !/[*_`\[<>~\n]|https?:\/\/|^(?: {4}|\t| {0,3}(?:#{1,6}(?:\s|$)|[-+]\s|\d+[.)]\s|-{3,}\s*$))/.test(text)) return undefined;
  const readable = text.replace(/\[([^\[\]\n]+)\]\((?:https?:\/\/|oh-computer:\/\/)[^)\n]*$/, "$1");
  return cleanHtml(Bun.markdown.html(readable, { autolinks: true, tagFilter: true }), true);
}
