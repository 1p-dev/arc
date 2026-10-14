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
import { appendInjectedUserMessageToTranscript } from "../../gateway/server-methods/chat-transcript-inject.js";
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
          playerOneSystem?: { type?: string; severity?: string; data?: { a2aTransfer?: Record<string, unknown> } };
          content?: unknown;
        };
      }
    )?.message;
    const system = message?.playerOneSystem;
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

function transcriptPathOf(sessionKey: string): string | null {
  const { entry, storePath } = loadSessionEntry(sessionKey);
  const sessionId = entry?.sessionId;
  if (!sessionId) {
    return null;
  }
  const transcriptPath = resolveTranscriptPath({ sessionId, storePath, sessionFile: entry?.sessionFile });
  return transcriptPath && fs.existsSync(transcriptPath) ? transcriptPath : null;
}

/**
 * A delivered message's row, written by the transcript's real user-row writer.
 *
 * What a turn that STARTS does to a chat: the session-input queue took the
 * message earlier, and only now does a row carry the delivery's key as its
 * `clientMessageId`. A test calls this late to stand in for a slow turn start.
 */
export function appendA2aDeliveredMessageRow(params: {
  sessionKey: string;
  clientMessageId: string;
  text: string;
}): void {
  const transcriptPath = transcriptPathOf(params.sessionKey);
  if (!transcriptPath) {
    throw new Error(`no transcript for ${params.sessionKey}`);
  }
  const written = appendInjectedUserMessageToTranscript({
    transcriptPath,
    message: params.text,
    clientMessageId: params.clientMessageId,
    provenance: { kind: "remote_peer" },
  });
  if (!written.ok) {
    throw new Error(`the message row was not written: ${JSON.stringify(written)}`);
  }
}

/** What a chat holds, in order: a delivered message as `message:<client id>`, a set's entry as its state. */
export function readA2aTransferChatOrder(sessionKey: string): string[] {
  const transcriptPath = transcriptPathOf(sessionKey);
  if (!transcriptPath) {
    return [];
  }
  const order: string[] = [];
  for (const line of fs.readFileSync(transcriptPath, "utf8").split("\n")) {
    let message:
      | { clientMessageId?: unknown; playerOneSystem?: { type?: string; data?: { a2aTransfer?: { state?: unknown } } } }
      | undefined;
    try {
      message = (JSON.parse(line) as { message?: typeof message })?.message;
    } catch {
      continue;
    }
    if (message?.playerOneSystem?.type === "a2a-transfer") {
      const state = message.playerOneSystem.data?.a2aTransfer?.state;
      order.push(typeof state === "string" ? state : "");
    } else if (typeof message?.clientMessageId === "string") {
      order.push(`message:${message.clientMessageId}`);
    }
  }
  return order;
}
