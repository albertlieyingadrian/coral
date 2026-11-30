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
