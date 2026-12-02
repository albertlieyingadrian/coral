import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** A folder of agent transcripts. */
export interface Root {
  kind: "claude" | "codex";
  path: string;
}

function children(dir: string): string[] {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/** The transcript folders inside `dir` when it is laid out as `claude/projects` and `codex/sessions`. */
export function rootsIn(dir: string): Root[] {
  return [
    { kind: "claude", path: join(dir, "claude", "projects") },
    { kind: "codex", path: join(dir, "codex", "sessions") },
  ];
}

/**
 * Where this Mac keeps transcripts: the default Claude and Codex folders, the folders named by
 * `CLAUDE_CONFIG_DIR` and `CODEX_HOME`, and each account folder a launcher keeps under
 * `~/.local/state/diocles`.
 *
 * `OH_SPONGE_TRANSCRIPTS` replaces all of them with one folder laid out as `claude/projects` and
 * `codex/sessions`, so a test or a demo store never reads the real ones.
 */
export function discoverRoots(home = homedir(), env: Record<string, string | undefined> = process.env): Root[] {
  const only = env.OH_BOARD_TRANSCRIPTS ?? env.OH_SPONGE_TRANSCRIPTS;
  const candidates: Root[] = only
    ? rootsIn(only)
    : [
        { kind: "claude", path: join(home, ".claude", "projects") },
        { kind: "codex", path: join(home, ".codex", "sessions") },
      ];
  if (!only) {
    if (env.CLAUDE_CONFIG_DIR) candidates.push({ kind: "claude", path: join(env.CLAUDE_CONFIG_DIR, "projects") });
    if (env.CODEX_HOME) candidates.push({ kind: "codex", path: join(env.CODEX_HOME, "sessions") });
    const state = join(home, ".local", "state", "diocles");
    for (const group of children(state)) {
      const name = group.split("/").pop() ?? "";
      for (const account of children(group)) {
        if (name.startsWith("claude-")) candidates.push({ kind: "claude", path: join(account, "config", "projects") });
        if (name.startsWith("codex-")) candidates.push({ kind: "codex", path: join(account, "home", "sessions") });
      }
    }
  }
  const seen = new Set<string>();
  const roots: Root[] = [];
  for (const root of candidates) {
    if (!existsSync(root.path) || !statSync(root.path).isDirectory()) continue;
    const real = realpathSync(root.path);
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push({ kind: root.kind, path: real });
  }
  return roots;
}

export interface TranscriptFile {
  root: Root;
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
  /** A Claude subagent transcript. */
  sidechain: boolean;
}

/** Every transcript under a root changed since `sinceMs`. */
export function listTranscripts(root: Root, sinceMs = 0): TranscriptFile[] {
  const out: TranscriptFile[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        let st;
        try {
          st = statSync(path);
        } catch {
          continue;
        }
        if (st.mtimeMs < sinceMs) continue;
        out.push({ root, path, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sidechain: root.kind === "claude" && path.includes("/subagents/") });
      }
    }
  };
  walk(root.path, 0);
  return out;
}
