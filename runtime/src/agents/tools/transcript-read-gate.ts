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
 * makes a public agent's transcript read as another agent's. A session store
 * configured outside the agents folder (`session.store`) holds its agents'
 * transcripts too, so a file there belongs to the agent whose store folder
 * holds it (review of A3, round 3, S1). A file in neither is no agent's chat.
 */

import fs from "node:fs";
import path from "node:path";
import { relativeWithin, resolvePlayerOneAgentsDir } from "../../canon/paths.js";
import { loadConfig } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { redactRunNoticeEntry } from "../../run-notice/redact.js";
import { listPublicAgentMarks, readPublicAgentMark } from "../../sessions/public-chat-marks.js";
import { type PublicChatVerdict, publicChatRefusal, publicChatVerdict } from "../../sessions/public-chat.js";
import { escapeRegExp } from "../../utils.js";
import { listAgentIds } from "../agent-scope.js";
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

/** Stands for an agent id in a store template, to find where the id sits in its folder. */
const AGENT_ID_PLACEHOLDER = "agent-id-placeholder";

/**
 * For a store template whose folder names the agent (`/data/{agentId}/sessions.json`),
 * the agent a file sits under, read off its path: a deleted agent's file too.
 */
function templateAgentId(store: string, file: string): string | undefined {
  const parts = path.dirname(resolveStorePath(store, { agentId: AGENT_ID_PLACEHOLDER })).split(AGENT_ID_PLACEHOLDER);
  if (parts.length !== 2) {
    return undefined;
  }
  const [before, after] = parts;
  // The folder the agent's segment starts in, and what the template writes
  // before and after the id.
  const parent = path.dirname(`${before}x`);
  const lead = before.slice(parent.length).replace(/^[\\/]+/, "");
  const shape = new RegExp(`^${escapeRegExp(lead)}([^/]+?)${escapeRegExp(after.replaceAll("\\", "/"))}/.`);
  const relative = relativeWithin(parent, file);
  const match = relative ? shape.exec(relative.replaceAll("\\", "/")) : null;
  return match?.[1] ? normalizeAgentId(match[1]) : undefined;
}

/**
 * The agents a transcript file may belong to. One for a file in an agent's
 * folder, or in the store folder a `session.store` template names by agent.
 * For a store folder the template shares between agents, every agent whose
 * store it is, the ones only the marks remember included. None outside them all.
 */
export function transcriptFileAgentIds(filePath: string): string[] {
  const file = realPath(filePath);
  const relative = relativeWithin(realPath(resolvePlayerOneAgentsDir()), file, { realpath: false });
  const folderAgent = relative?.split(/[\\/]/)[0];
  if (folderAgent) {
    return [normalizeAgentId(folderAgent)];
  }
  const cfg = loadConfig();
  const store = cfg.session?.store;
  if (!store) {
    // The default store lives in the agents folder.
    return [];
  }
  const named = templateAgentId(store, file);
  if (named) {
    return [named];
  }
  const marked = listPublicAgentMarks();
  const candidates = new Set([...listAgentIds(cfg), ...(marked === "unreadable" ? [] : marked)]);
  return [...candidates].filter((agentId) => {
    const within = relativeWithin(path.dirname(resolveStorePath(store, { agentId })), file);
    return within !== null && within !== "";
  });
}

/**
 * Verify a caller-named path as a session transcript and return its resolved
 * canonical realpath, or null when it may not be opened (T-1208).
 *
 * Only a real file (links followed) named `*.jsonl` or `*.jsonl.deleted.*`
 * sitting directly inside an agent's `sessions/` folder, or directly inside the
 * configured `session.store` folder of a known agent, is accepted. Callers
 * should open the returned realpath rather than the caller-supplied string.
 */
export function resolveSessionTranscriptFile(filePath: unknown): string | null {
  if (typeof filePath !== "string" || filePath === "" || filePath.includes("\0")) {
    return null;
  }
  try {
    const file = fs.realpathSync(path.resolve(filePath));
    if (!/\.jsonl(\.deleted\.[^/\\]*)?$/.test(path.basename(file)) || !fs.statSync(file).isFile()) {
      return null;
    }
    const relative = relativeWithin(realPath(resolvePlayerOneAgentsDir()), file, { realpath: false });
    if (relative) {
      const parts = relative.split(/[\\/]/);
      return parts.length === 3 && parts[1] === "sessions" ? file : null;
    }
    const cfg = loadConfig();
    const store = cfg.session?.store;
    if (!store) {
      return null;
    }
    const marked = listPublicAgentMarks();
    const knownAgents = new Set([...listAgentIds(cfg), ...(marked === "unreadable" ? [] : marked)]);
    for (const agentId of knownAgents) {
      const storeDir = realPath(path.dirname(resolveStorePath(store, { agentId })));
      const within = relativeWithin(storeDir, file, { realpath: false });
      if (within && !within.includes("/") && !within.includes("\\")) {
        return file;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * May a caller-named path be opened as a transcript at all? Only a real file
 * (links followed) named `*.jsonl` or `*.jsonl.deleted.*` that sits directly
 * in an agent's `sessions/` folder, or directly in the folder a configured
 * `session.store` gives a known agent. Any doubt answers false (T-1208).
 */
export function isSessionTranscriptFile(filePath: unknown): boolean {
  return resolveSessionTranscriptFile(filePath) !== null;
}

/** The agent a transcript file belongs to, or undefined when it is no agent's chat. */
export function transcriptFileAgentId(filePath: string): string | undefined {
  return transcriptFileAgentIds(filePath)[0];
}

const STRICTNESS: Record<PublicChatVerdict["access"], number> = { visible: 0, fenced: 1, hidden: 2 };

/** The chats one read may be: the key's, when its agent's file it is; else each file agent's. */
function chatsRead(sessionKey: string | undefined, fileAgents: string[]): Array<{ key: string; fileAgent?: string }> {
  if (fileAgents.length === 0) {
    return sessionKey ? [{ key: sessionKey }] : [];
  }
  const keyAgent = sessionKey ? resolveAgentIdFromSessionKey(sessionKey) : undefined;
  if (sessionKey && keyAgent && fileAgents.includes(keyAgent)) {
    return [{ key: sessionKey, fileAgent: keyAgent }];
  }
  return fileAgents.map((fileAgent) => ({ key: `agent:${fileAgent}:transcript`, fileAgent }));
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
  const fileAgents = params.transcriptFile ? transcriptFileAgentIds(params.transcriptFile) : [];
  // The file's folder names the chat's agent when it lies in one; a file
  // outside every agent's folder and store is still the chat the key names
  // (review of A3, round 2, S1). Only a file with neither is no agent's chat.
  // A store folder several agents share answers for each, and the strictest
  // answer stands.
  const keys = chatsRead(params.sessionKey, fileAgents);
  let strictest: { key: string; verdict: PublicChatVerdict } | undefined;
  for (const { key, fileAgent } of keys) {
    // A file in the folder of an agent that was ever jailed is public: no file
    // name ties it to one chat with certainty (a later session of a marked
    // chat, a topic or fork file), so the agent's mark decides (round 2, S2).
    const agentMark = fileAgent ? readPublicAgentMark(fileAgent) : "unmarked";
    const verdict = publicChatVerdict({
      requesterAgentId: params.requesterAgentId,
      sessionKey: key,
      optIn: params.optIn,
      knownPublic: agentMark === "marked" || (agentMark === "unreadable" ? "unreadable" : false),
    });
    if (!strictest || STRICTNESS[verdict.access] > STRICTNESS[strictest.verdict.access]) {
      strictest = { key, verdict };
    }
  }
  if (!strictest) {
    return { kind: "visible" };
  }
  const { key, verdict } = strictest;
  const { access, why } = verdict;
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
  rawEntry: { type?: string; message?: unknown; summary?: unknown; timestamp?: unknown },
  index: number,
  sessionKey: string,
): Record<string, unknown> {
  const entry = redactRunNoticeEntry(rawEntry);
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
