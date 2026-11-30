/**
 * Codex rollouts: `sessions/YYYY/MM/DD/rollout-*.jsonl`, one `{timestamp, type, payload}` per line.
 *
 * The first line, `session_meta`, says who drives the session (`source`): `cli` or `vscode` is a
 * person at a terminal, `exec` is a script or another agent, and `subagent` is a session one
 * agent started for another. The approval reviewer (`subagent.other = "guardian"`) re-reads
 * another session's actions, so its sessions are skipped rather than counted twice.
 *
 * Messages are `event_msg` `item_completed` items in current versions, and `event_msg`
 * `user_message` / `agent_message` in older ones.
 */
import { createHash } from "node:crypto";
import { Collector, DEV_SERVER, SCREENSHOT, strings, type EntryContext } from "./collect.ts";
import type { Principal, Relation } from "../types.ts";

const APP = "codex";

export interface CodexState {
  session?: string;
  cwd?: string;
  model?: string;
  provider?: string;
  /** `human`, `exec`, `subagent`, `guardian` or `other:<source>`. */
  driver?: string;
  /** This file records messages as `item_completed` items. */
  items?: boolean;
}

export function driverOf(source: unknown): string {
  if (typeof source === "string") {
    if (source === "exec") return "exec";
    if (source === "cli" || source === "vscode" || source === "tui") return "human";
    return `other:${source}`;
  }
  if (source && typeof source === "object" && "subagent" in source) {
    const s = (source as { subagent: unknown }).subagent;
    if (s && typeof s === "object" && (s as { other?: unknown }).other === "guardian") return "guardian";
    return "subagent";
  }
  return "human";
}

const shortHash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

function textOf(content: unknown, type: string): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === type || b.type === "text" || b.type === "Text" || b.type === "input_text" || b.type === "output_text"))
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("\n");
}

export function codexEntry(e: any, state: CodexState, c: Collector, device: string, source = "codex"): void {
  if (!e || typeof e !== "object") return;
  const p = e.payload ?? {};
  if (e.type === "session_meta") {
    // A forked session starts with its parent's meta line too; the first one is this file's.
    if (state.session) return;
    state.session = p.id;
    state.cwd = p.cwd;
    state.provider = p.model_provider;
    state.driver = driverOf(p.source);
    return;
  }
  if (e.type === "turn_context") {
    if (typeof p.model === "string") state.model = p.model;
    if (typeof p.cwd === "string") state.cwd = p.cwd;
    return;
  }
  const at: string | undefined = typeof e.timestamp === "string" ? e.timestamp : undefined;
  const session = state.session;
  if (!session || !at) return;
  if (state.driver === "guardian") return c.countUrls("skipped:approval-reviewer", p);
  c.touch(session, source, device, at, state.cwd);

  const subagent = state.driver === "subagent";
  const agent: Principal = { kind: "agent", provider: state.provider ?? "openai", model: state.model, app: APP, ...(subagent ? { subagent: true } : {}) };
  const user: Principal =
    state.driver === "human"
      ? { kind: "human" }
      : subagent
        ? { kind: "agent", app: APP, via: "subagent-brief" }
        : { kind: "automation", app: APP, via: state.driver?.replace(/^other:/, "") ?? "unknown" };
  const userRelation: Relation = user.kind === "agent" ? "mentioned" : "sent";
  const agentRelation: Relation = subagent ? "mentioned" : "sent";
  const ctx = (entryKey: string): EntryContext => ({ source, device, session, project: state.cwd, at, entryKey });

  const userMessage = (text: string, entryKey: string) => {
    if (!text) return;
    if (user.kind === "human") {
      const first = text.trim().split("\n")[0];
      if (first) c.title(session, source, device, first, false);
    }
    c.emitText(ctx(entryKey), text, user, userRelation);
  };

  if (e.type === "event_msg") {
    if (p.type === "item_completed") {
      const it = p.item ?? {};
      const id = String(it.id ?? shortHash(JSON.stringify(it)));
      if (it.type === "UserMessage") {
        state.items = true;
        userMessage(textOf(it.content, "text"), `${session}:${id}`);
      } else if (it.type === "AgentMessage") {
        state.items = true;
        c.emitText(ctx(`${session}:${id}`), textOf(it.content, "Text"), agent, agentRelation);
      } else if (it.type === "Extension" && it.kind === "web.search") {
        const a = it.action ?? {};
        if ((a.type === "openPage" || a.type === "findInPage") && typeof a.url === "string") c.emitUrl(ctx(`${session}:${id}`), a.url, agent, "visited");
        c.countUrls("skipped:search-results", it.results);
      } else if (it.type === "CommandExecution") {
        const cmd = typeof it.command === "string" ? it.command : JSON.stringify(it.command ?? "");
        if (DEV_SERVER.test(cmd)) c.activity("dev-server", ctx(id), APP);
        else if (SCREENSHOT.test(cmd)) c.activity("screenshot", ctx(id), APP);
        c.countUrls("skipped:tool-output", it.aggregated_output);
        c.countUrls("skipped:tool-input:exec", cmd);
      } else if (it.type === "FileChange") {
        for (const path of Object.keys(it.changes ?? {})) {
          if (/\.html?$/i.test(path)) c.activity("html-file", ctx(id), APP);
          else if (/\.svg$/i.test(path)) c.activity("svg-file", ctx(id), APP);
        }
      }
      return;
    }
    if (p.type === "user_message" && !state.items) return userMessage(String(p.message ?? ""), `${session}:u:${at}:${shortHash(String(p.message ?? ""))}`);
    if (p.type === "agent_message" && !state.items)
      return c.emitText(ctx(`${session}:a:${at}:${shortHash(String(p.message ?? ""))}`), String(p.message ?? ""), agent, agentRelation);
    return;
  }

  if (e.type === "response_item") {
    if (p.type === "web_search_call") {
      const a = p.action ?? {};
      if ((a.type === "open_page" || a.type === "find_in_page") && typeof a.url === "string") c.emitUrl(ctx(`${session}:w:${p.id ?? at}`), a.url, agent, "visited");
      return;
    }
    if (p.type === "function_call" && /^(send_message_to_user|request_user_input)/.test(String(p.name))) {
      let args: unknown = p.arguments;
      try {
        args = JSON.parse(String(p.arguments));
      } catch {}
      return c.emitText(ctx(`${session}:${p.call_id ?? at}`), strings(args).join("\n"), agent, "sent");
    }
    if (p.type === "function_call_output" || p.type === "custom_tool_call_output") return c.countUrls("skipped:tool-output", p.output);
    if (p.type === "custom_tool_call" || p.type === "function_call") {
      const input = String(p.input ?? p.arguments ?? "");
      if (c.options.activities) {
        if (p.name === "apply_patch") for (const m of input.matchAll(/\*\*\* (Add|Update) File: (\S+)/g)) {
          if (/\.html?$/i.test(m[2]!)) c.activity("html-file", ctx(p.call_id ?? at), APP);
          else if (/\.svg$/i.test(m[2]!)) c.activity("svg-file", ctx(p.call_id ?? at), APP);
        }
        else if (DEV_SERVER.test(input)) c.activity("dev-server", ctx(p.call_id ?? at), APP);
        else if (SCREENSHOT.test(input)) c.activity("screenshot", ctx(p.call_id ?? at), APP);
      }
      return c.countUrls(`skipped:tool-input:${p.name}`, input);
    }
    if (p.type === "message") return c.countUrls("skipped:client-context", p.content);
  }
}

export function codexLineWanted(bytes: Buffer, activities: boolean): boolean {
  if (bytes.length < 4096) return true;
  if (bytes.indexOf("http") !== -1) return true;
  if (bytes.indexOf('"session_meta"') !== -1 || bytes.indexOf('"turn_context"') !== -1) return true;
  return activities && (bytes.indexOf('"custom_tool_call"') !== -1 || bytes.indexOf('"FileChange"') !== -1 || bytes.indexOf('"CommandExecution"') !== -1);
}
