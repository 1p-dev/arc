// A scheduled task's answer posted into the chat that created it
// (`delivery.mode: "chat"`), as the agent's message, without starting a turn.
//
// THE CHAT IS THE TASK'S OWN, BY ITS RECORDED KEY. The key comes from the job's
// delivery, set when the task was created (`cron/delivery-preflight.ts`), and
// nothing here looks for another chat: a chat that is gone or in the Trash is
// not posted into, and the run's answer stays in its run history with the
// reason recorded. No fallback to the agent's main chat or its last
// conversation, which is how a private answer once reached the wrong person
// (#532).
//
// NO TURN. The row is appended in the chat's session lane, behind any turn the
// chat is running, under the transcript's write lock: written next to a live
// run it could fork the parent chain, and steered into one it would become
// part of that turn. Nothing is queued as input, so no model call follows.
//
// The decision (can this chat take it?) is made at once, so the run's
// delivery status is known when the run ends; the write waits its turn in the
// lane and checks the chat again, since a chat can be trashed in between.

import fs from "node:fs";
import path from "node:path";
import { resolveSessionAgentId } from "../agents/agent-scope.js";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import { acquireSessionWriteLock } from "../agents/session-write-lock.js";
import { sessionIndexGet } from "../chat-catalog/session-index.js";
import { resolveSessionFilePath } from "../config/sessions/paths.js";
import type { CronChatPost, CronChatPostOutcome } from "../cron/chat-delivery.js";
import type { CronDeliveryChat } from "../cron/delivery-preflight.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import { indexTranscriptMessage } from "../sessions/session-index-message.js";
import { deriveSessionChatType, isA2aSessionKeyShape } from "../sessions/session-key-utils.js";
import { isChatGenerationTrashed } from "../trash/store.js";
import { appendInjectedAssistantMessageToTranscript } from "./server-methods/chat-transcript-inject.js";
import { loadSessionEntry } from "./session-utils.lookup.js";
import { transcriptHasIdempotencyKey } from "./system-entry.js";
import { prepareTranscriptForSystemEntryAppend } from "./transcript-warm.js";

const log = createSubsystemLogger("cron");

/**
 * A person's own web chat: a lead chat in the catalogue (not a helper, a
 * scheduled run, a flow or an API caller), and not a conversation on a channel
 * or with another installation, which have their own ways to be reached.
 */
function isPersonsWebChat(sessionKey: string, chatKind: string): boolean {
  return chatKind === "chat" && deriveSessionChatType(sessionKey) === "unknown" && !isA2aSessionKeyShape(sessionKey);
}

/** The chat a task could post into, by any spelling of its key. */
export function readCronDeliveryChat(sessionKey: string): CronDeliveryChat {
  const { entry, canonicalKey } = loadSessionEntry(sessionKey);
  const key = canonicalKey || sessionKey.trim();
  const sessionId = entry?.sessionId;
  const row = sessionId ? sessionIndexGet(key) : null;
  if (!sessionId || !row || row.deletedAt) {
    return { state: "missing", sessionKey: key };
  }
  if (isChatGenerationTrashed(key, sessionId)) {
    return { state: "trashed", sessionKey: key };
  }
  if (!isPersonsWebChat(key, row.chatKind)) {
    return { state: "not-a-chat", sessionKey: key };
  }
  return { state: "ok", sessionKey: key };
}

const NOT_POSTED_WORDS: Record<Exclude<CronDeliveryChat["state"], "ok">, string> = {
  missing: "not posted: the chat it posts into no longer exists",
  trashed: "not posted: the chat it posts into is in the Trash",
  "not-a-chat": "not posted: the chat it posts into is not a person's web chat",
};

function readChatOrMissing(sessionKey: string): CronDeliveryChat {
  try {
    return readCronDeliveryChat(sessionKey);
  } catch {
    return { state: "missing", sessionKey };
  }
}

async function writePost(sessionKey: string, post: CronChatPost): Promise<void> {
  const chat = readChatOrMissing(sessionKey);
  if (chat.state !== "ok") {
    log.info(`evt=cron_chat_post_skipped jobId=${post.marker.jobId} reason=${chat.state}`);
    return;
  }
  const { cfg, storePath, entry } = loadSessionEntry(chat.sessionKey);
  if (!entry?.sessionId) {
    log.info(`evt=cron_chat_post_skipped jobId=${post.marker.jobId} reason=missing`);
    return;
  }
  const transcriptPath = resolveSessionFilePath(
    entry.sessionId,
    entry.sessionFile ? { sessionFile: entry.sessionFile } : undefined,
    storePath ? { sessionsDir: path.dirname(storePath) } : undefined,
  );
  if (!fs.existsSync(transcriptPath)) {
    log.info(`evt=cron_chat_post_skipped jobId=${post.marker.jobId} reason=no-transcript`);
    return;
  }
  const lock = await acquireSessionWriteLock({ sessionFile: transcriptPath });
  try {
    await prepareTranscriptForSystemEntryAppend(transcriptPath);
    if (transcriptHasIdempotencyKey(transcriptPath, post.idempotencyKey)) {
      return;
    }
    const appended = appendInjectedAssistantMessageToTranscript({
      transcriptPath,
      message: post.text,
      idempotencyKey: post.idempotencyKey,
      scheduledTask: post.marker,
      broadcastSessionKey: chat.sessionKey,
    });
    if (!appended.ok) {
      log.warn(`evt=cron_chat_post_failed jobId=${post.marker.jobId} error=${appended.error ?? "unknown"}`);
      return;
    }
    // No run wrote this row, so nothing else tells the catalogue: without it the
    // chat would not show the answer as its latest message, nor as unread.
    if (appended.message) {
      indexTranscriptMessage({
        sessionKey: chat.sessionKey,
        agentId: resolveSessionAgentId({ sessionKey: chat.sessionKey, config: cfg }),
        message: appended.message,
        logger: log,
        source: "cron chat post",
      });
    }
    log.info(`evt=cron_chat_post jobId=${post.marker.jobId} status=${post.marker.status}`);
  } finally {
    await lock.release();
  }
}

/**
 * Post one run's answer into the task's chat. Answers at once whether the chat
 * can take it; the row itself lands after any turn the chat is running.
 */
export function postCronResultToChat(params: { sessionKey: string; post: CronChatPost }): CronChatPostOutcome {
  const chat = readChatOrMissing(params.sessionKey);
  if (chat.state !== "ok") {
    log.info(`evt=cron_chat_post_skipped jobId=${params.post.marker.jobId} reason=${chat.state}`);
    return { status: "not-posted", reason: NOT_POSTED_WORDS[chat.state] };
  }
  void enqueueCommandInLane(resolveSessionLane(chat.sessionKey), () => writePost(chat.sessionKey, params.post)).catch(
    (err: unknown) => {
      log.warn(
        `evt=cron_chat_post_failed jobId=${params.post.marker.jobId} error=${err instanceof Error ? err.message : String(err)}`,
      );
    },
  );
  return { status: "posted" };
}
