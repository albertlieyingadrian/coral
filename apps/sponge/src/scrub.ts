import { canonicalize } from "./url.ts";

/**
 * Replace credentials in free text before it is stored as context.
 *
 * Transcripts sometimes hold pasted keys. The index copies text around each address, so it
 * would copy a key that happened to sit next to a link. Each pattern below matches a credential
 * format with a fixed shape; the last one catches long mixed-case random strings.
 */
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[private key]"],
  [/\b(sk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,})/g, "[key]"],
  [/\b((?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9]{16,})/g, "[key]"],
  [/\b(gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g, "[key]"],
  [/\b(xox[abposr]-[A-Za-z0-9-]{10,})/g, "[key]"],
  [/\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, "[key]"],
  [/\b(AIza[0-9A-Za-z_-]{35})/g, "[key]"],
  [/\b(npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,})/g, "[key]"],
  [/\b(eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, "[token]"],
  // Before the key=value rule, which would otherwise take the word Bearer as the value.
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/g, "$1 [redacted]"],
  [/\b((?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|client[_-]?secret|authorization)["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi, "$1[redacted]"],
];

/** A run of at least 32 letters and digits using upper case, lower case and digits. */
const RANDOM = /(?<![A-Za-z0-9/_.-])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9/_.-])/g;

function looksRandom(s: string): boolean {
  return /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);
}

const ADDRESS = /\bhttps?:\/\/[^\s<>"'`\\^|]+/gi;

export function scrubText(text: string): string {
  let out = text.replace(ADDRESS, (raw) => {
    const c = canonicalize(raw);
    return c ? (c.secret ? c.url : raw) : raw.replace(/\/\/[^/@\s]*@/, "//");
  });
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out.replace(RANDOM, (m) => (looksRandom(m) ? "[redacted]" : m));
}

/** Text around one occurrence, cut at word boundaries and flattened to one line. */
export function contextAround(text: string, index: number, length: number, radius = 260): string {
  const flat = (s: string) => s.replace(/\s+/g, " ").trim();
  if (text.length <= radius * 2 + length) return scrubText(flat(text));
  let start = Math.max(0, index - radius);
  let end = Math.min(text.length, index + length + radius);
  if (start > 0) {
    const space = text.indexOf(" ", start);
    if (space !== -1 && space < index) start = space + 1;
  }
  if (end < text.length) {
    const space = text.lastIndexOf(" ", end);
    if (space > index + length) end = space;
  }
  return scrubText((start > 0 ? "… " : "") + flat(text.slice(start, end)) + (end < text.length ? " …" : ""));
}

/**
 * Formats that are a credential whatever surrounds them. A posted file is checked against these
 * alone: the looser rules above (a long mixed-case run, `token = …`) would also flag ordinary
 * code, data and embedded images.
 */
const CREDENTIALS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "a private key"],
  [/\bsk-(?:ant-|proj-|live-)[A-Za-z0-9_-]{20,}/, "an API key"],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/, "a Stripe key"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/, "a GitHub token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "a Slack token"],
  [/\bhooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{8,}/, "a Slack webhook"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "an AWS key"],
  [/\bAIza[0-9A-Za-z_-]{35}/, "a Google API key"],
  [/\b(?:npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,})/, "a package registry token"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, "a signed token (JWT)"],
  [/\bBearer\s+(?=[A-Za-z0-9._~+/=-]*[0-9])(?=[A-Za-z0-9._~+/=-]*[A-Za-z])[A-Za-z0-9._~+/=-]{24,}/, "a bearer token"],
  [/\bhttps?:\/\/[^\s/:@"'<>]+:(?![^\s@"'<>]*(?:password|passwd|pass|secret|token|x{3,}|\*{3,}|<|\$\{|\{\{))[^\s/@"'<>]{6,}@/i, "a password in an address"],
];

/**
 * An embedded file (`data:…;base64,…`) is data, and long runs of it can look like anything. The
 * run ends at the first character base64 doesn't use, or carries on over whole lines of nothing
 * but base64, the way long runs are wrapped. Words after it on its line are text again.
 */
const EMBEDDED = /data:[\w.+-]+\/[\w.+-]+(?:;[\w.+-]+=[\w.+-]+)*;base64,[A-Za-z0-9+/=]*(?:\r?\n[ \t]*[A-Za-z0-9+/=]+[ \t]*(?=\r?\n|$))*/g;

/**
 * The first credential in a file's text, as a line number (from 1) and what it looks like. Null
 * when there is none. The credential itself is never returned, so nobody prints it.
 */
export function findCredential(text: string): { line: number; what: string } | null {
  // A match wholly inside embedded data is data. One that starts a line is still checked: a
  // wrapped run takes in whole lines, and a credential can sit alone on the line after one.
  const embedded: [number, number][] = [];
  for (const m of text.matchAll(EMBEDDED)) embedded.push([m.index, m.index + m[0].length]);
  const startsLine = (start: number) => /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", start - 1) + 1, start));
  const isData = (start: number, end: number) => !startsLine(start) && embedded.some(([s, e]) => start >= s && end <= e);
  let first: { index: number; what: string } | null = null;
  for (const [re, what] of CREDENTIALS) {
    for (const m of text.matchAll(new RegExp(re.source, `${re.flags}g`))) {
      if (first && m.index >= first.index) break;
      if (isData(m.index, m.index + m[0].length)) continue;
      first = { index: m.index, what };
      break;
    }
  }
  if (!first) return null;
  let line = 1;
  for (let i = text.indexOf("\n"); i !== -1 && i < first.index; i = text.indexOf("\n", i + 1)) line++;
  return { line, what: first.what };
}
