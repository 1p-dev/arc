/**
 * The public-chat rule for the tools that read a transcript straight from its
 * file or its chat key: `debug_session_read`, `debug_session_list`,
 * `session_digest`, and the harness's `chat_read` and `chats_list` over MCP
 * (review of audit item A3, M1). Each read went to any chat, a public
 * sandboxed agent's included, raw.
 *
 * The gate is the one the session tools apply (`sessions/public-chat.ts`):
 * hidden by default, fenced on `publicChats: true`, a jailed agent's own chats
 * fenced. A transcript named by its file belongs to the agent whose folder
 * holds it, read after following links, so neither a `../` nor a symbolic link
 * makes a public agent's transcript read as another agent's. A file outside
 * every agent's folder is no agent's chat.
 */

import fs from "node:fs";
import path from "node:path";
import { relativeWithin, resolvePlayerOneAgentsDir } from "../../canon/paths.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readPublicAgentMark } from "../../sessions/public-chat-marks.js";
import { publicChatRefusal, publicChatVerdict } from "../../sessions/public-chat.js";
import { historyRecord } from "./sessions-history-format.js";
import { fencePublicChatReportText, projectPublicChatMessage } from "./sessions-public-chat.js";

/** A real path, links followed; the path as given when it does not exist. */
function realPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** The agent whose folder holds this transcript file, or undefined outside every agent's folder. */
export function transcriptFileAgentId(filePath: string): string | undefined {
  const relative = relativeWithin(realPath(resolvePlayerOneAgentsDir()), realPath(filePath), { realpath: false });
  const agentId = relative?.split(/[\\/]/)[0];
  return agentId ? normalizeAgentId(agentId) : undefined;
}

export type ChatReadGate =
  /** An ordinary chat, or a file that is no agent's chat: read as it is. */
  | { kind: "visible" }
  /** A public chat this reader may see: every line goes fenced, keyed by `sessionKey`. */
  | { kind: "fenced"; sessionKey: string }
  | { kind: "refused"; error: string };

/**
 * May this reader read this transcript? `sessionKey` is the chat it asked for;
 * `transcriptFile`, when known, is the file actually read, and it decides
 * whose chat this is, since that is what the reader will see.
 */
export function gateChatRead(params: {
  requesterAgentId: string | null;
  sessionKey?: string;
  transcriptFile?: string;
  optIn: boolean;
}): ChatReadGate {
  const fileAgent = params.transcriptFile ? transcriptFileAgentId(params.transcriptFile) : undefined;
  // The file's folder names the chat's agent when it lies in one; a file
  // outside every agent's folder (a session store configured elsewhere) is
  // still the chat the key names (review of A3, round 2, S1). Only a file with
  // neither is no agent's chat.
  const key = fileAgent
    ? params.sessionKey && resolveAgentIdFromSessionKey(params.sessionKey) === fileAgent
      ? params.sessionKey
      : `agent:${fileAgent}:transcript`
    : params.sessionKey;
  if (!key) {
    return { kind: "visible" };
  }
  // A file in the folder of an agent that was ever jailed is public: no file
  // name ties it to one chat with certainty (a later session of a marked chat,
  // a topic or fork file), so the agent's mark decides (round 2, S2).
  const agentMark = fileAgent ? readPublicAgentMark(fileAgent) : "unmarked";
  const { access, why } = publicChatVerdict({
    requesterAgentId: params.requesterAgentId,
    sessionKey: key,
    optIn: params.optIn,
    knownPublic: agentMark === "marked" || (agentMark === "unreadable" ? "unreadable" : false),
  });
  if (access === "hidden") {
    return { kind: "refused", error: publicChatRefusal({ what: "This transcript", sessionKey: key, why }) };
  }
  return access === "fenced" ? { kind: "fenced", sessionKey: key } : { kind: "visible" };
}

/**
 * One debug transcript entry of a public chat: its index, its kind and its
 * message as a public chat's reader gets it (`projectPublicChatMessage`). The
 * raw entry is left out, since all of it is the visitor's to shape; a
 * compaction's summary is fenced as the account of their words it is.
 */
export function projectPublicChatDebugEntry(
  entry: { type?: string; message?: unknown; summary?: unknown; timestamp?: unknown },
  index: number,
  sessionKey: string,
): Record<string, unknown> {
  if (entry.message !== undefined) {
    const message = historyRecord(projectPublicChatMessage(entry.message, sessionKey)) ?? {};
    return { index, ...message };
  }
  if (entry.type === "compaction" && typeof entry.summary === "string") {
    return {
      index,
      role: "compaction",
      type: "compaction",
      content: fencePublicChatReportText(entry.summary, sessionKey),
      ...(typeof entry.timestamp === "string" ? { timestamp: entry.timestamp } : {}),
    };
  }
  return { index, role: entry.type ?? "raw", type: entry.type };
}
