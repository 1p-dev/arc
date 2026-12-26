/**
 * Locate or create the session file `chat.appendMessage` writes into.
 *
 * Moved out of `plugin/src/chat-attachments.ts` by plugin-migration chunk 09
 * series B, and kept apart from the manifest and media half in the same move
 * because the import-graph guard measured the alternative: hanging the whole
 * file off `player-one/plugin-sdk/player-one-session-index` -- which one plugin caller
 * needs, `rpc/onboarding-kickoff.ts` (chunk 11), through a dynamic import --
 * pulled the media-understanding runtime and the Workspace layer behind it and
 * added 239 modules to that seam and 237 to `player-one-agent-model-tools`, which
 * reaches it. This half needs the session store and nothing else.
 *
 * Body verbatim from the plugin module.
 */

import { randomUUID } from "crypto";
import * as fs from "fs/promises";
import * as nodePath from "path";
import { resolvePlayerOneStateDir } from "../canon/paths.js";
import { SessionStore } from "../config/sessions.js";
import { createPlayerOneSessionTranscriptHeader } from "../config/sessions/transcript-header.js";
import { CURRENT_PLAYER_ONE_SESSION_VERSION } from "../config/sessions/types.js";
import { loadSessionMeta, parseAgentIdFromKey, resolveSessionFile } from "./session-files.js";

export async function ensureAppendableSession(
  sessionKey: string,
  options?: { newSessionMessageOrigin?: "api" },
): Promise<{
  agentId: string;
  sessionId: string;
  filePath: string;
  created: boolean;
  playerOneSessionVersion?: number;
}> {
  const rawAgentId = parseAgentIdFromKey(sessionKey) ?? "main";
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(rawAgentId)) {
    throw new Error("Invalid append session agent id");
  }
  const agentId = rawAgentId.toLowerCase();
  const loadedMeta = await loadSessionMeta(sessionKey);
  const loadedAgentDir = (loadedMeta as { __agentDir?: string } | undefined)?.__agentDir;
  // The key determines the storage principal. A legacy scan may find the same
  // key in a stale/deleted agent directory; that metadata cannot redirect an
  // append into a different namespace.
  const meta = !loadedAgentDir || loadedAgentDir.trim().toLowerCase() === agentId ? loadedMeta : undefined;
  const proposedSessionId =
    typeof meta?.sessionId === "string" && meta.sessionId.trim().length > 0 ? meta.sessionId : randomUUID();
  const sessionsDir = nodePath.join(resolvePlayerOneStateDir(), "agents", agentId, "sessions");
  await fs.mkdir(sessionsDir, { recursive: true });

  // Resolve identity and version inside the point-write lock. A creator that
  // won after our initial point read is authoritative; never replace its id or
  // version with the speculative values above.
  let created = false;
  const storePath = nodePath.join(sessionsDir, "sessions.json");
  const stored = await SessionStore.mutate(storePath, sessionKey, (existing) => {
    const source = existing ?? meta;
    created = !source;
    const base: Record<string, unknown> =
      source && typeof source === "object" ? { ...(source as Record<string, unknown>) } : {};
    delete base.__agentDir;
    // What is appended starts the chat, if only a refused message had made its row.
    delete base.startRefused;
    const authoritativeSessionId =
      typeof base.sessionId === "string" && base.sessionId.trim().length > 0 ? base.sessionId : proposedSessionId;
    base.sessionId = authoritativeSessionId;
    if (created) {
      base.playerOneSessionVersion = CURRENT_PLAYER_ONE_SESSION_VERSION;
      if (options?.newSessionMessageOrigin && base.messageOrigin === undefined) {
        base.messageOrigin = options.newSessionMessageOrigin;
      }
    }
    if (typeof base.sessionFile !== "string" || base.sessionFile.trim().length === 0) {
      base.sessionFile = nodePath.join(sessionsDir, `${authoritativeSessionId}.jsonl`);
    }
    base.updatedAt = Date.now();
    return base as never;
  });
  if (!stored || typeof stored.sessionId !== "string" || !stored.sessionId.trim()) {
    throw new Error("SessionStore did not return an appendable session entry");
  }

  const sessionId = stored.sessionId;
  const playerOneSessionVersion =
    typeof stored.playerOneSessionVersion === "number" ? stored.playerOneSessionVersion : undefined;
  const resolutionMeta = { ...stored, __agentDir: agentId };
  let filePath = await resolveSessionFile(resolutionMeta, sessionKey);
  if (!filePath) {
    filePath = nodePath.join(sessionsDir, `${sessionId}.jsonl`);
  }

  try {
    await fs.access(filePath);
  } catch {
    const initialContents =
      playerOneSessionVersion === CURRENT_PLAYER_ONE_SESSION_VERSION
        ? `${JSON.stringify(createPlayerOneSessionTranscriptHeader({ sessionId }))}\n`
        : "";
    try {
      await fs.writeFile(filePath, initialContents, { encoding: "utf-8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }

  return { agentId, sessionId, filePath, created, playerOneSessionVersion };
}
