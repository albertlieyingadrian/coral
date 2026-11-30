/**
 * Finding, normalizing and classifying web addresses in agent transcripts.
 *
 * Three rules hold everywhere in this file:
 * - A credential in an address (a token, key or signature in the query, a user and password,
 *   a webhook secret in the path) is replaced before the address is stored or shown.
 * - An address that does something when opened (unsubscribe, confirm, sign in, pay) is marked
 *   `action` and is never fetched.
 * - Identity ignores what does not change the page: case of the host, `www.`, default ports,
 *   the fragment, a trailing slash, tracking parameters and parameter order.
 */

export interface FoundUrl {
  /** The address as written, minus trailing punctuation that belongs to the sentence. */
  raw: string;
  /** Where it starts in the text. */
  index: number;
  /** The text of a Markdown link around it, `[label](url)`, when there is one. */
  label?: string;
}

/** Characters an address can contain when written in prose, code or Markdown. */
const ADDRESS = /\bhttps?:\/\/[^\s<>"'`\\^|]+/gi;

export function findUrls(text: string): FoundUrl[] {
  const found: FoundUrl[] = [];
  for (const match of text.matchAll(ADDRESS)) {
    const raw = trimAddress(match[0]);
    if (raw.length < 12) continue;
    const index = match.index ?? 0;
    found.push({ raw, index, label: markdownLabel(text, index) });
  }
  return found;
}

function count(s: string, ch: string): number {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

/** Drop sentence punctuation and closing brackets the address did not open. */
export function trimAddress(address: string): string {
  let s = address;
  for (;;) {
    const last = s.at(-1);
    if (!last) return s;
    if (".,;:!?*_~'\"»”’".includes(last)) s = s.slice(0, -1);
    else if (last === ")" && count(s, "(") < count(s, ")")) s = s.slice(0, -1);
    else if (last === "]" && count(s, "[") < count(s, "]")) s = s.slice(0, -1);
    else if (last === "}" && count(s, "{") < count(s, "}")) s = s.slice(0, -1);
    else return s;
  }
}

function markdownLabel(text: string, index: number): string | undefined {
  if (index < 3 || text[index - 1] !== "(" || text[index - 2] !== "]") return undefined;
  const close = index - 2;
  let depth = 0;
  for (let i = close; i >= 0 && close - i <= 300; i--) {
    if (text[i] === "]") depth++;
    else if (text[i] === "[" && --depth === 0) {
      const label = text.slice(i + 1, close).replace(/\s+/g, " ").trim();
      return label && !/^https?:\/\//i.test(label) ? label : undefined;
    }
  }
  return undefined;
}

/** Query parameters that only say where a click came from. */
const TRACKING = new Set([
  "fbclid", "gclid", "dclid", "msclkid", "yclid", "igshid", "mc_cid", "mc_eid", "_hsenc", "_hsmi",
  "ref_src", "ref_url", "oly_anon_id", "oly_enc_id", "rb_clickid", "vero_id", "wickedid", "spm",
  "share_id", "si", "feature", "trk", "trkCampaign", "sharer", "s_cid", "cmpid", "ncid",
]);

/** Query parameters whose value is a credential. */
const SECRET_PARAM =
  /^(token|access[_-]?token|id[_-]?token|refresh[_-]?token|auth|auth[_-]?token|authorization|key|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|sig|signature|code|session|session[_-]?id|sid|jwt|otp|ticket|nonce|private[_-]?token|pat|hmac|x-amz-signature|x-amz-credential|x-amz-security-token|x-goog-signature|x-goog-credential|magic|invite[_-]?code|reset[_-]?token|confirmation[_-]?token|verification[_-]?token|_vercel_share|x-vercel-protection-bypass)$/i;
const SECRET_SUFFIX = /(token|secret|signature|password)$/i;

/** Hosts whose path itself is a credential. */
const SECRET_PATH = [
  /^hooks\.slack\.com$/,
  /^(discord|discordapp)\.com$/, // /api/webhooks/<id>/<token>
  /^api\.telegram\.org$/, // /bot<token>/...
  /^hooks\.zapier\.com$/,
];

/** Paths that do something when opened. */
const ACTION_PATH =
  /(^|\/)(unsubscribe|logout|log-out|signout|sign-out|verify|verification|confirm|magic[-_]?link|reset[-_]?password|password\/reset|invite|activate|oauth|authorize|callback|approve|accept-invite|one[-_]?click|login\/token|auth\/callback|c\/pay)(\/|$|\?)/i;

/** A path segment that looks like a one-time token rather than a name. */
function looksLikeToken(segment: string): boolean {
  if (segment.length < 24 || !/^[A-Za-z0-9_\-.~%]+$/.test(segment)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(segment)).length;
  return classes >= 2 && !/^[0-9a-f]{40}$/.test(segment); // a git object id is a name
}

export interface Canonical {
  /** Identity of the page. Two addresses with the same key are the same link. */
  key: string;
  /** The address to open and show: credentials replaced, tracking removed, fragment kept. */
  url: string;
  /** Host without `www.`. */
  host: string;
  /** A credential was found and replaced. */
  secret: boolean;
  /** The address does something when opened. */
  action: boolean;
}

const REDACTED = "REDACTED";

/** Normalize an address, or return null when it is not a usable web address. */
export function canonicalize(raw: string): Canonical | null {
  if (/[{}$]|%7B|<[a-z]/i.test(raw)) return null; // a template, not an address
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || (!host.includes(".") && host !== "localhost" && !host.startsWith("["))) return null;
  if (host.startsWith("www.")) host = host.slice(4);
  let secret = false;
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
    secret = true;
  }
  const params: [string, string][] = [];
  for (const [name, value] of u.searchParams) {
    if (name.toLowerCase().startsWith("utm_") || TRACKING.has(name)) continue;
    if (SECRET_PARAM.test(name) || SECRET_SUFFIX.test(name)) {
      params.push([name, REDACTED]);
      secret = true;
    } else params.push([name, value]);
  }
  let segments = u.pathname.split("/");
  const action = ACTION_PATH.test(u.pathname) || host === "checkout.stripe.com";
  const secretHost = SECRET_PATH.some((re) => re.test(host));
  if (secretHost || action) {
    // On webhook hosts everything after the first path segment can be the secret, whatever its length.
    const before = segments.join("/");
    segments = segments.map((s, i) => ((secretHost && i >= 2 && s) || looksLikeToken(s) || /^bot\d+:/.test(s) ? REDACTED : s));
    if (segments.join("/") !== before) secret = true;
  }
  let path = segments.join("/");
  if (path.length > 1 && path.endsWith("/")) path = path.slice(0, -1);
  const port = u.port && !((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) ? `:${u.port}` : "";
  const query = (list: [string, string][]) =>
    list.length ? "?" + list.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&") : "";
  const sorted = [...params].sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  const scheme = u.protocol.slice(0, -1);
  const shownHost = u.hostname.toLowerCase() + port;
  // A fragment can hold a credential too (OAuth implicit flow); keep only short, plain anchors.
  const fragment = u.hash && u.hash.length <= 80 && !/(token|key|secret|code)=/i.test(u.hash) ? u.hash : "";
  if (u.hash && !fragment && /=/.test(u.hash)) secret = true;
  return {
    key: `${scheme === "http" ? "https" : scheme}://${host}${port}${path || "/"}${query(sorted)}`,
    url: `${scheme}://${shownHost}${path || "/"}${query(params)}${fragment}`,
    host,
    secret,
    action,
  };
}

export type Kind =
  | "pr" | "issue" | "ci" | "commit" | "code" | "release" | "repo" | "github"
  | "local" | "preview" | "dashboard" | "artifact" | "chat" | "action" | "namespace" | "placeholder"
  | "docs" | "package" | "video" | "paper" | "post" | "discussion" | "web";

export interface Classified {
  kind: Kind;
  /** The address belongs to the owner: their GitHub account or organization, or a site they run. */
  own: boolean;
  /** `owner/repo` for GitHub addresses. */
  repo?: string;
  /** A short title made from the address alone, for when nothing better is known. */
  label: string;
}

export interface Owner {
  /** GitHub users and organizations that are the owner's. */
  github: string[];
  /** Hosts (without `www.`) of sites the owner runs; subdomains count. */
  sites: string[];
}

const PRIVATE_HOST =
  /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[::1?\]|\[f[cd][0-9a-f:]*\])$|\.(local|localhost|internal|lan|home\.arpa|ts\.net)$/i;
const NAMESPACE_HOST = /^(w3\.org|json-schema\.org|schemas\.xmlsoap\.org|ns\.adobe\.com|purl\.org|xmlns\.com|schema\.org|opensource\.org\/licenses)$/;
const PLACEHOLDER_HOST = /(^|\.)(example\.(com|org|net)|test|invalid)$/;
const DASHBOARD = [
  /^dashboard\.stripe\.com$/, /^dash\.cloudflare\.com$/, /^one\.dash\.cloudflare\.com$/, /^(us|eu|app)\.posthog\.com$/,
  /^console\.(cloud\.google|aws\.amazon|anthropic)\.com$/, /^appstoreconnect\.apple\.com$/, /^platform\.openai\.com$/,
  /^vercel\.com$/, /^supabase\.com$/, /^app\.netlify\.com$/, /^portal\.azure\.com$/, /^admin\./, /^analytics\.google\.com$/,
  /^search\.google\.com$/, /^developer\.apple\.com$/,
];
const PREVIEW = /\.(vercel\.app|pages\.dev|workers\.dev|netlify\.app|ngrok(-free)?\.app|ngrok\.io|trycloudflare\.com|loca\.lt|onrender\.com|fly\.dev|railway\.app)$/;
const VIDEO = /^(youtube\.com|youtu\.be|m\.youtube\.com|vimeo\.com|loom\.com|twitch\.tv)$/;
const PAPER = /^(arxiv\.org|biorxiv\.org|medrxiv\.org|doi\.org|dx\.doi\.org|pubmed\.ncbi\.nlm\.nih\.gov|ncbi\.nlm\.nih\.gov|nature\.com|science\.org|cell\.com|sciencedirect\.com|link\.springer\.com|openreview\.net|aclanthology\.org|semanticscholar\.org|journals\.plos\.org|elifesciences\.org|pnas\.org|jstor\.org)$/;
const PACKAGE = /^(npmjs\.com|pypi\.org|crates\.io|docs\.rs|pkg\.go\.dev|rubygems\.org|packagist\.org|formulae\.brew\.sh|hub\.docker\.com|marketplace\.visualstudio\.com|swiftpackageindex\.com|jsr\.io)$/;
const DISCUSSION = /^(news\.ycombinator\.com|lobste\.rs|reddit\.com|old\.reddit\.com|stackoverflow\.com|[a-z]+\.stackexchange\.com|discourse\.[a-z.]+|forums\.[a-z.]+|community\.[a-z.]+)$/;
const POST = /^(x\.com|twitter\.com|mobile\.twitter\.com|threads\.net|bsky\.app|mastodon\.social|linkedin\.com|substack\.com|medium\.com|[a-z0-9-]+\.substack\.com)$/;

export function classify(c: Canonical, owner: Owner): Classified {
  const { host } = c;
  const { pathname: path, search } = new URL(c.url);
  // What a title falls back to: the address without its scheme or a lone "/", and with the part of
  // the query that names the page (a video's v=, a thread's id=), which canonicalize kept.
  const where = host + (path === "/" ? "" : path) + search;
  const parts = path.split("/").filter(Boolean);
  const ownSite = owner.sites.some((s) => host === s || host.endsWith("." + s));
  const result = (kind: Kind, label: string, extra: Partial<Classified> = {}): Classified => ({
    kind: c.action ? "action" : kind,
    own: ownSite,
    label,
    ...extra,
  });
  if (PRIVATE_HOST.test(host)) return result("local", where);
  if (NAMESPACE_HOST.test(host) || (host === "w3.org" && /^\/(1999|2000|2001|XML)\//.test(path))) return result("namespace", where);
  if (PLACEHOLDER_HOST.test(host)) return result("placeholder", where);
  if (host === "github.com" && parts.length >= 1) {
    const [org, repo, section, id] = parts;
    const name = repo ? `${org}/${repo}` : org!;
    const own = owner.github.some((o) => o.toLowerCase() === org!.toLowerCase());
    const gh = (kind: Kind, label: string) => ({ ...result(kind, label), own, repo: repo ? name : undefined });
    if (!repo) return gh("github", org!);
    if (section === "pull" && id) return gh("pr", `${name}#${id}`);
    if (section === "issues" && id) return gh("issue", `${name}#${id}`);
    if (section === "actions" || section === "runs" || section === "checks") return gh("ci", `${name} ${parts.slice(2).join("/")}`);
    if (section === "commit" || section === "compare" || section === "commits") return gh("commit", `${name} ${section} ${(id ?? "").slice(0, 12)}`);
    if (section === "blob" || section === "tree" || section === "raw" || section === "blame") return gh("code", `${name}/${parts.slice(4).join("/") || parts.slice(3).join("/")}`);
    if (section === "releases" || section === "tags") return gh("release", `${name} ${parts.slice(3).join("/") || "releases"}`);
    if (section === "settings" || section === "security" || section === "pulls" || section === "issues" || section === "insights" || section === "deployments")
      return gh("dashboard", `${name} ${section}`);
    if (!section) return gh("repo", name);
    return gh("github", `${name} ${section}`);
  }
  if (host === "gist.github.com") return result("code", "gist " + (parts[1] ?? parts[0] ?? ""));
  if (/^(raw|objects|avatars|user-images|private-user-images)\.githubusercontent\.com$/.test(host) || host === "api.github.com" || host === "uploads.github.com")
    return { ...result("github", where), own: owner.github.some((o) => parts[0]?.toLowerCase() === o.toLowerCase() || parts[1]?.toLowerCase() === o.toLowerCase()) };
  if (host === "claude.ai" && /\/artifact\//.test(path)) return result("artifact", "Artifact " + (parts.at(-1) ?? "").slice(0, 8));
  if (/^(claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com|perplexity\.ai)$/.test(host)) return result("chat", where);
  if (PREVIEW.test(host)) return result("preview", host);
  if (DASHBOARD.some((re) => re.test(host)) || /^(console|dashboard|dash|admin)\./.test(host)) return result("dashboard", where);
  if (VIDEO.test(host)) return result("video", where);
  if (PAPER.test(host) || /\.pdf$/i.test(path)) return result("paper", where);
  if (PACKAGE.test(host)) return result("package", where);
  if (DISCUSSION.test(host)) return result("discussion", where);
  if (POST.test(host)) return result("post", where);
  if (/^(docs|developer|developers|devdocs|learn|support|help|platform|code)\./.test(host) || /^\/(docs|documentation|reference|api|guide|guides|manual)(\/|$)/.test(path))
    return result("docs", where);
  return result("web", where);
}

/** Kinds that the reading list hides unless asked: work traffic, machinery and dead ends. */
export const NOISE_KINDS: ReadonlySet<Kind> = new Set<Kind>(["local", "namespace", "placeholder", "action", "preview", "dashboard", "ci", "chat"]);

/** Why a link is hidden from the reading list by default, or null when it is shown. */
export function noiseReason(k: Classified, c: Pick<Canonical, "secret">): string | null {
  if (c.secret) return "carries a credential";
  if (NOISE_KINDS.has(k.kind)) return k.kind;
  if (k.own && (k.kind === "pr" || k.kind === "issue" || k.kind === "commit" || k.kind === "code" || k.kind === "release" || k.kind === "github" || k.kind === "repo"))
    return "own GitHub work";
  if (k.own) return "own site";
  return null;
}
