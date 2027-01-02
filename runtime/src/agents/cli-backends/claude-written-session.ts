import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../utils.js";
import type { CliWrittenSessionProof } from "../cli-backends.js";

const DEFAULT_POLL_INTERVAL_MS = 50;
const MAX_DIRECT_READ_BYTES = 2 * 1024 * 1024;

function isSafeSessionId(sessionId: string): boolean {
  return Boolean(sessionId && !sessionId.includes("/") && !sessionId.includes("\\") && !sessionId.includes(".."));
}

/**
 * Matches Claude Code's project folder name derivation for paths up to its
 * truncation length (`[^a-zA-Z0-9]` replaced with `-`).
 */
export function claudeProjectDirSlug(workspaceDir: string): string {
  return workspaceDir.replace(/[^a-zA-Z0-9]/g, "-");
}

export function resolveClaudeConfigDir(env: Record<string, string>): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (configured) {
    return configured;
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return path.join(home, ".claude");
}

function resolveCanonicalWorkspace(workspaceDir: string): string {
  try {
    return fs.realpathSync(workspaceDir);
  } catch {
    return workspaceDir;
  }
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Locate Claude Code's `<sessionId>.jsonl` under `<claudeConfigDir>/projects/`.
 * Checks the direct canonical-cwd slug first and falls back to immediate child
 * folders of `projects/` so hashed long-path folders (>200 chars) also resolve.
 */
export async function findClaudeSessionFile(params: {
  claudeConfigDir: string;
  workspaceDir: string;
  sessionId: string;
}): Promise<string | undefined> {
  if (!isSafeSessionId(params.sessionId)) {
    return undefined;
  }
  const projectsDir = path.join(params.claudeConfigDir, "projects");
  const fileName = `${params.sessionId}.jsonl`;
  const canonicalWorkspace = resolveCanonicalWorkspace(params.workspaceDir);
  const directPath = path.join(projectsDir, claudeProjectDirSlug(canonicalWorkspace), fileName);
  if (await isExistingFile(directPath)) {
    return directPath;
  }
  const entries = await fs.promises.readdir(projectsDir, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const candidate = path.join(projectsDir, entry.name, fileName);
    if (candidate === directPath) {
      continue;
    }
    if (await isExistingFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Claude Code refuses `--resume` on a 0-byte file or a file containing only
 * `queue-operation` lines. Once a complete newline-terminated `user` or
 * `assistant` JSONL record is on disk, `--resume` succeeds even after SIGKILL.
 */
export async function hasClaudeConversationRecord(filePath: string): Promise<boolean> {
  let content: string;
  try {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile() || stat.size === 0) {
      return false;
    }
    if (stat.size <= MAX_DIRECT_READ_BYTES) {
      content = await fs.promises.readFile(filePath, "utf8");
    } else {
      const handle = await fs.promises.open(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(MAX_DIRECT_READ_BYTES);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        content = buf.toString("utf8", 0, bytesRead);
      } finally {
        await handle.close();
      }
    }
  } catch {
    return false;
  }
  const lastNewline = content.lastIndexOf("\n");
  if (lastNewline === -1) {
    return false;
  }
  const lines = content.slice(0, lastNewline).split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed) && (parsed.type === "user" || parsed.type === "assistant")) {
        return true;
      }
    } catch {
      // Ignore partial or malformed lines.
    }
  }
  return false;
}

export function createClaudeWrittenSessionProof(pollIntervalMs = DEFAULT_POLL_INTERVAL_MS): CliWrittenSessionProof {
  return {
    watch({ backend, sessionId, workspaceDir, env, onWritten }) {
      const trimmedId = sessionId?.trim();
      if (!trimmedId || !isSafeSessionId(trimmedId)) {
        return null;
      }
      if (backend.args?.includes("--no-session-persistence")) {
        return null;
      }
      const claudeConfigDir = resolveClaudeConfigDir(env);
      let stopped = false;
      let discoveredPath: string | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const scheduleNext = (delayMs: number) => {
        if (stopped) {
          return;
        }
        timer = setTimeout(() => {
          timer = undefined;
          void poll();
        }, delayMs);
        timer.unref?.();
      };

      const poll = async () => {
        if (stopped) {
          return;
        }
        try {
          if (!discoveredPath) {
            discoveredPath = await findClaudeSessionFile({
              claudeConfigDir,
              workspaceDir,
              sessionId: trimmedId,
            });
          }
          if (!stopped && discoveredPath && (await hasClaudeConversationRecord(discoveredPath))) {
            stopped = true;
            onWritten(trimmedId);
            return;
          }
        } catch {
          // Transient filesystem errors leave the turn unresumable until a later poll proves the file.
        }
        scheduleNext(pollIntervalMs);
      };

      scheduleNext(Math.min(25, pollIntervalMs));

      return {
        stop() {
          stopped = true;
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
        },
      };
    },
  };
}

export const claudeCliWrittenSessionProof: CliWrittenSessionProof = createClaudeWrittenSessionProof();
