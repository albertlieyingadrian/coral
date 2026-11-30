/**
 * Claude Code transcripts: one JSON entry per line, in `<projects>/<folder>/<session>.jsonl`, and
 * subagent transcripts in `<projects>/<folder>/<session>/subagents/*.jsonl`.
 *
 * Who wrote a user entry comes from its structural fields, not its text:
 * `origin.kind`, then `turnOrigin`, then `promptSource`. Entries from older versions carry none
 * of these, and only then does a leading wrapper tag (`<task-notification>`, command output)
 * decide.
 */
import { Collector, DEV_SERVER, SCREENSHOT, strings, urlFields, type EntryContext } from "./collect.ts";
import type { Principal } from "../types.ts";

const HUMAN: Principal = { kind: "human" };
const APP = "claude-code";

/** Blocks inside a person's message that the client added: command output, reminders, caveats. */
const ADDED_BLOCKS =
  /<(system-reminder|local-command-stdout|local-command-stderr|local-command-caveat|bash-stdout|bash-stderr|command-message|command-name|user-memory-input)>[\s\S]*?<\/\1>/g;

/** The person's own words in a user message: added blocks removed, their tags unwrapped. */
export function humanText(text: string): string {
  return text.replace(ADDED_BLOCKS, " ").replace(/<\/?(command-args|bash-input|pasted_content)[^>]*>/g, " ");
}

function wrapped(text: string): Principal | undefined {
  const t = text.trimStart();
  if (t.startsWith("<task-notification>")) return { kind: "automation", app: APP, via: "task-notification" };
  if (/^<(local-command-stdout|local-command-stderr|bash-stdout|bash-stderr)>/.test(t)) return { kind: "automation", app: APP, via: "command-output" };
  if (/^<(system-reminder|local-command-caveat)>/.test(t) && humanText(t).trim() === "") return { kind: "automation", app: APP, via: "system" };
  return undefined;
}

export function userPrincipal(e: any, text: string): Principal {
  const origin = e.origin?.kind;
  if (origin === "human") return wrapped(text) ?? HUMAN;
  if (origin === "peer") return { kind: "agent", app: APP, via: "peer" };
  if (typeof origin === "string") return { kind: "automation", app: APP, via: origin };
  const turn = e.turnOrigin;
  if (turn === "peer") return { kind: "agent", app: APP, via: "peer" };
  if (typeof turn === "string" && turn !== "human") return { kind: "automation", app: APP, via: turn.replace(/_/g, "-") };
  if (e.promptSource === "system" || e.promptSource === "sdk") return { kind: "automation", app: APP, via: e.promptSource };
  return wrapped(text) ?? HUMAN;
}

/** Tools that open a page. */
const VISIT = /^(WebFetch|mcp__.*__(navigate|tabs_create|tabs_create_mcp|browser_batch|open_url|open_page))$/;
/** Tools whose input is a message to another agent. */
const TO_AGENT = /^(Agent|Task|SendMessage|SubagentHandback|SendToProject|SendToProjectContext)$/;
/** Tools whose input is a message to the person. */
const TO_HUMAN = /^(AskUserQuestion|PushNotification)$/;
const VISUAL_SKILLS = new Set(["pptx", "docx", "xlsx", "pdf", "dataviz", "artifact-design", "artifact-diagramming", "docs", "frontend-design", "canvas-design", "algorithmic-art"]);

function tool(block: any, ctx: EntryContext, agent: Principal, c: Collector): void {
  const name = String(block.name ?? "");
  const input = block.input ?? {};
  if (VISIT.test(name)) {
    for (const url of urlFields(input)) c.emitUrl(ctx, url, agent, "visited", typeof input.prompt === "string" ? input.prompt.slice(0, 400) : undefined);
    return;
  }
  if (TO_AGENT.test(name)) return c.emitText(ctx, strings(input).join("\n"), agent, "mentioned");
  if (TO_HUMAN.test(name)) return c.emitText(ctx, strings(input).join("\n"), agent, "sent");
  // Not indexed: commands, file writes and other tool inputs. Counted for the evidence report.
  if (c.options.activities) {
    const path = String(input.file_path ?? "");
    if (name === "Artifact" && (!input.action || input.action === "publish") && (input.file_path || input.type_url)) c.activity("artifact-publish", ctx, APP);
    else if (name === "mcp__easel__chart") c.activity("chart", ctx, APP);
    else if (name === "Write" && /\.html?$/i.test(path)) c.activity("html-file", ctx, APP);
    else if (name === "Write" && /\.svg$/i.test(path)) c.activity("svg-file", ctx, APP);
    else if (name === "Skill" && VISUAL_SKILLS.has(String(input.skill ?? "").replace(/^.*:/, ""))) c.activity(`skill:${String(input.skill).replace(/^.*:/, "")}`, ctx, APP);
    else if (/^mcp__claude_ai_Claude_Docs__(batch|create)$/.test(name)) c.activity("claude-doc", ctx, APP);
    else if (name === "Bash" && DEV_SERVER.test(String(input.command ?? ""))) c.activity("dev-server", ctx, APP);
    else if (name === "Bash" && SCREENSHOT.test(String(input.command ?? ""))) c.activity("screenshot", ctx, APP);
  }
  c.countUrls(`skipped:tool-input:${/^mcp__/.test(name) ? "mcp" : name}`, input);
}

/**
 * What a web tool's result says about pages: a fetch tool's summary of the page it opened, or the
 * titles of a web search's results. The addresses in tool output are still not indexed as
 * sightings; this only describes pages.
 */
function pageText(r: any, ctx: EntryContext, c: Collector): void {
  if (typeof r.url === "string" && typeof r.result === "string" && typeof r.code === "number") {
    if (r.code >= 200 && r.code < 400) c.page(ctx, r.url, "fetch", undefined, r.result);
    return;
  }
  if (typeof r.query === "string" && Array.isArray(r.results))
    for (const group of r.results)
      for (const item of Array.isArray(group?.content) ? group.content : [])
        if (typeof item?.url === "string" && typeof item?.title === "string") c.page(ctx, item.url, "search", item.title);
}

export interface ClaudeFile {
  /** A subagent transcript: its user messages are another agent's brief. */
  sidechain: boolean;
}

export function claudeEntry(e: any, file: ClaudeFile, c: Collector, device: string, source = "claude"): void {
  if (!e || typeof e !== "object") return;
  const session: string | undefined = e.sessionId ?? e.session_id;
  if (e.type === "ai-title" && session && typeof e.aiTitle === "string") return c.title(session, source, device, e.aiTitle, true);
  if (e.type !== "user" && e.type !== "assistant") {
    if (e.type === "api-request-blob" || e.type === "api-request") c.countUrls("skipped:request-copy", e);
    return;
  }
  const at: string | undefined = typeof e.timestamp === "string" ? e.timestamp : undefined;
  if (!session || !at) return;
  c.touch(session, source, device, at, e.cwd);
  const sidechain = file.sidechain || e.isSidechain === true;
  const content = e.message?.content;
  const base = { source, device, session, project: e.cwd, at };
  const key = e.uuid ?? `${session}:${at}`;

  if (e.type === "user") {
    if (e.isCompactSummary || e.isVisibleInTranscriptOnly) return c.countUrls("skipped:compaction-summary", content);
    if (e.isMeta) return c.countUrls("skipped:client-context", content);
    const result = e.toolUseResult;
    if (result && typeof result === "object" && !Array.isArray(result)) pageText(result, { ...base, entryKey: `${key}:result` }, c);
    const blocks: any[] = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
    blocks.forEach((b, i) => {
      if (b?.type === "tool_result") return c.countUrls("skipped:tool-output", b.content);
      if (b?.type !== "text" || typeof b.text !== "string") return;
      const by: Principal = sidechain ? { kind: "agent", app: APP, via: "subagent-brief" } : userPrincipal(e, b.text);
      const text = by.kind === "human" ? humanText(b.text) : b.text;
      if (by.kind === "human" && !sidechain) {
        const firstLine = text.trim().split("\n")[0] ?? "";
        if (firstLine) c.title(session, source, device, firstLine, false);
      }
      c.emitText({ ...base, entryKey: `${key}:${i}` }, text, by, by.kind === "agent" ? "mentioned" : "sent");
    });
    return;
  }

  const model: string | undefined = e.message?.model;
  if (model === "<synthetic>") return;
  const agent: Principal = { kind: "agent", provider: "anthropic", model, app: APP, ...(sidechain ? { subagent: true } : {}) };
  (Array.isArray(content) ? content : []).forEach((b: any, i: number) => {
    const ctx = { ...base, entryKey: `${key}:${i}` };
    if (b?.type === "text" && typeof b.text === "string") c.emitText(ctx, b.text, agent, sidechain ? "mentioned" : "sent");
    else if (b?.type === "tool_use") tool(b, ctx, agent, c);
    else if (b?.type === "thinking") c.countUrls("skipped:thinking", b.thinking);
  });
}

/** Lines worth parsing: short ones (titles, small messages) and any that hold an address. */
export function claudeLineWanted(bytes: Buffer, activities: boolean): boolean {
  if (bytes.length < 2048) return true;
  if (bytes.indexOf("http") !== -1) return true;
  return activities && bytes.indexOf('"tool_use"') !== -1;
}
