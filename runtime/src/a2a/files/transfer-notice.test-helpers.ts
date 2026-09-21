/**
 * A real chat to tell, and what it was told, for the transfer tests.
 *
 * THE CLAIM UNDER TEST IS THAT A PERSON SEES SOMETHING IN THEIR CHAT, so the
 * chat is made the way production makes a conversation's chat
 * (`ensureA2aLocalChat`) and the notices are read off the transcript the real
 * appender wrote. A spy on `appendSystemEntry` would prove a function was
 * called; it would not notice the entry being refused for want of a session,
 * which is the failure this feature most plausibly has.
 *
 * One reader for the three files that need it, the same shape as
 * `outbound.test.ts`'s reader for the delivery door.
 */

import fs from "node:fs";
import { resolveTranscriptPath } from "../../gateway/server-methods/chat-transcript-append.js";
import { loadSessionEntry } from "../../gateway/session-utils.lookup.js";
import type { A2aTestEnvironment } from "../a2a.test-helpers.js";
import { ensureA2aLocalChat } from "../conversation/local-chat.js";

export type A2aTransferNoticeRow = {
  state: string;
  text: string;
  severity: string;
  data: Record<string, unknown>;
};

/**
 * Make the chat a transfer's notices land in. Idempotent, as production's is.
 *
 * Given an `env`, the agent is DECLARED first: a bare test environment starts
 * with an empty agent list and the session store refuses a chat for an agent
 * nobody configured. A plain local agent, which is what hosts a conversation.
 * A fixture that has already declared its agents passes none, because writing
 * the list here would replace the one it wrote.
 */
export async function ensureA2aTransferTestChat(params: {
  env?: Pick<A2aTestEnvironment, "writeAgentsConfig">;
  sessionKey: string;
  agentId: string;
}): Promise<void> {
  params.env?.writeAgentsConfig([{ id: params.agentId }]);
  await ensureA2aLocalChat({ sessionKey: params.sessionKey, agentId: params.agentId });
}

/** Every `a2a-transfer` entry this chat holds, oldest first. */
export function readA2aTransferNotices(sessionKey: string): A2aTransferNoticeRow[] {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return [];
  }
  const transcriptPath = resolveTranscriptPath({ sessionId, storePath, sessionFile: entry?.sessionFile });
  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return [];
  }
  const notices: A2aTransferNoticeRow[] = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const message = (
      parsed as {
        message?: {
          openclawSystem?: { type?: string; severity?: string; data?: { a2aTransfer?: Record<string, unknown> } };
          content?: unknown;
        };
      }
    )?.message;
    const system = message?.openclawSystem;
    if (system?.type !== "a2a-transfer") {
      continue;
    }
    const content = message?.content;
    const text = Array.isArray(content)
      ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
      : typeof content === "string"
        ? content
        : "";
    const data = system.data?.a2aTransfer ?? {};
    notices.push({
      state: typeof data.state === "string" ? data.state : "",
      text,
      severity: system.severity ?? "",
      data,
    });
  }
  return notices;
}
