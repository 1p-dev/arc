/**
 * Routed reply alerts (D6, A2, N-10).
 *
 * "An agent replied in a chat nobody is reading" goes through the same
 * notification router and modes as everything else, at level `normal` (A2).
 * It is NOT an inbox item (`itemId` is absent; nothing is written to
 * `operator_requests`): it points to the chat (`chatId: reply.sessionKey`).
 *
 * The "is anyone already reading this chat" check runs here before routing so
 * it applies uniformly on every channel (web UI, phone, Telegram, email, ...).
 *
 * Nothing on the chat reply path waits for this: `replyFinished` returns at
 * once and hands the routing + delivery work to a bounded non-blocking outbox.
 */

import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { PushOutbox } from "../push/outbox.js";
import {
  getSubagentDepth,
  isA2aSessionKeyShape,
  isAcpSessionKey,
  isSubagentSessionKey,
  normalizeSessionKey,
} from "../sessions/session-key-utils.js";
import type { ChatKind } from "../sessions/session-kind.js";
import { routeNotification, type RouteNotificationResult } from "./router.js";
import { buildNotificationTags } from "./tags.js";

/**
 * True when a session key belongs to a non-operator agent session (coding-harness
 * ACP session, subagent, or agent-to-agent session). Pure over the key alone, so
 * worker replies fail closed even when no session-index row exists yet.
 */
export function isWorkerReplySessionKey(sessionKey: string): boolean {
  const normalized = normalizeSessionKey(sessionKey);
  if (!normalized) {
    return false;
  }
  return (
    isAcpSessionKey(normalized) ||
    isSubagentSessionKey(normalized) ||
    getSubagentDepth(normalized) > 0 ||
    isA2aSessionKeyShape(normalized) ||
    normalized.startsWith("a2a:") ||
    normalized.includes(":a2a:")
  );
}

/** One live chat-client connection that currently has the chat open. */
export type ChatViewer = {
  readonly deviceId: string | null;
  /** The person signed in on that connection, or null when the instance cannot tell. */
  readonly userId: string | null;
};

/** What the catalogue, roster, and live session state say about a chat, gathered once per reply. */
export type ReplyChatFacts = {
  readonly chatKind: ChatKind;
  readonly agentId: string;
  /** The agent's own name (or product name fallback), used as the notification sender/title. */
  readonly agentName: string;
  /** The chat was born on an external channel (Telegram, WhatsApp, ...). */
  readonly onChannel: boolean;
  /** Another instance started the chat (shared and team rooms). */
  readonly startedElsewhere: boolean;
  readonly voiceCallLive: boolean;
  readonly projectId?: string;
  /** True when the chat belongs to a pretend project (D-1127). */
  readonly pretend?: boolean;
  /** True for ACP harness, subagent, agent-to-agent, parent-spawned, Engram sleep, or webhook ingress sessions. */
  readonly workerSession?: boolean;
};

function isSilentOrEmptyReplyText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || isSilentReplyText(trimmed, SILENT_REPLY_TOKEN)) {
    return true;
  }
  if (!trimmed.startsWith("NO_") || trimmed.length >= SILENT_REPLY_TOKEN.length) {
    return false;
  }
  return SILENT_REPLY_TOKEN.startsWith(trimmed);
}

export type FinishedReply = {
  readonly sessionKey: string;
  readonly runId: string;
  /** The reply's visible text: the assistant's own words, never tool output. */
  readonly text: string;
  readonly aborted: boolean;
  /** Live chat UI connection that started or steered this turn, if any. */
  readonly initiatorConnId?: string;
};

export type ReplyAlertFacts = {
  readonly sessionKey?: string;
  readonly text: string;
  readonly aborted: boolean;
  readonly chatKind: ChatKind;
  readonly workerSession?: boolean;
  readonly onChannel: boolean;
  readonly startedElsewhere: boolean;
  readonly voiceCallLive: boolean;
  readonly pretend?: boolean;
  readonly viewers: readonly ChatViewer[];
};

export type ReplyAlertSkipReason =
  | "no-reply-text"
  | "stopped"
  | "not-a-persons-chat"
  | "worker-session"
  | "channel-chat"
  | "started-elsewhere"
  | "voice-call"
  | "pretend-project"
  | "being-read";

export type ReplyAlertDecision =
  | { readonly notify: false; readonly reason: ReplyAlertSkipReason }
  | { readonly notify: true };

/**
 * Whether a finished reply should trigger a routed reply alert (D6, A2).
 *
 * Pure over the facts the caller gathered — no I/O, no clock, no channel names:
 *
 * 1. Nothing to say: a run that ended with no visible reply notifies nobody.
 * 2. A run the person stopped is not news to them.
 * 3. Only a person's own chat (not helpers, scheduled runs, flows, or API chats).
 * 4. A chat born on an external channel already notifies on that channel.
 * 5. A chat started by another instance notifies on the other side.
 * 6. A live voice call on the chat: the person is hearing the reply.
 * 7. A pretend project chat stays inside its pretend fence (D-1127).
 * 8. Nobody is alerted about a chat someone is already reading, on any channel.
 */
export function decideReplyAlert(facts: ReplyAlertFacts): ReplyAlertDecision {
  if (isSilentOrEmptyReplyText(facts.text)) {
    return { notify: false, reason: "no-reply-text" };
  }
  if (facts.aborted) {
    return { notify: false, reason: "stopped" };
  }
  if (facts.chatKind !== "chat") {
    return { notify: false, reason: "not-a-persons-chat" };
  }
  if (facts.workerSession || (facts.sessionKey !== undefined && isWorkerReplySessionKey(facts.sessionKey))) {
    return { notify: false, reason: "worker-session" };
  }
  if (facts.onChannel) {
    return { notify: false, reason: "channel-chat" };
  }
  if (facts.startedElsewhere) {
    return { notify: false, reason: "started-elsewhere" };
  }
  if (facts.voiceCallLive) {
    return { notify: false, reason: "voice-call" };
  }
  if (facts.pretend) {
    return { notify: false, reason: "pretend-project" };
  }
  if (facts.viewers.length > 0) {
    return { notify: false, reason: "being-read" };
  }
  return { notify: true };
}

export type ReplyAlertLogger = {
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type ChatViewersLookupOptions = {
  readonly initiatorConnId?: string;
};

export type ReplyAlertServiceDeps = {
  readonly outbox: Pick<PushOutbox, "submit">;
  readonly chatFacts: (sessionKey: string) => ReplyChatFacts;
  readonly chatViewers: (sessionKey: string, opts?: ChatViewersLookupOptions) => ChatViewer[];
  readonly route?: typeof routeNotification;
  readonly now?: () => number;
  /** Optional emergency kill-switch (`gateway.notifications.replyAlerts.enabled`). Defaults to true. */
  readonly enabled?: () => boolean;
  readonly log: ReplyAlertLogger;
};

export type ReplyAlertService = {
  /** A reply finished. Returns at once; never throws. */
  readonly replyFinished: (reply: FinishedReply) => void;
};

/** How long a finished run is remembered so the same reply is never notified twice. */
export const RECENT_REPLY_TTL_MS = 10 * 60_000;
export const RECENT_REPLY_MAX = 512;

export function createReplyAlertService(deps: ReplyAlertServiceDeps): ReplyAlertService {
  const now = deps.now ?? Date.now;
  const route = deps.route ?? routeNotification;
  /** `sessionKey\nrunId` -> when it was queued. Bounded by age and by count. */
  const recentReplies = new Map<string, number>();

  const alreadyQueued = (reply: FinishedReply, nowMs: number): boolean => {
    for (const [key, at] of recentReplies) {
      if (nowMs - at > RECENT_REPLY_TTL_MS || recentReplies.size > RECENT_REPLY_MAX) {
        recentReplies.delete(key);
      }
    }
    const key = `${reply.sessionKey}\n${reply.runId}`;
    if (recentReplies.has(key)) {
      return true;
    }
    recentReplies.set(key, nowMs);
    return false;
  };

  return {
    replyFinished: (reply) => {
      const nowMs = now();
      // Cheapest refusals happen synchronously before queuing anything.
      if (
        deps.enabled?.() === false ||
        !reply.sessionKey ||
        isWorkerReplySessionKey(reply.sessionKey) ||
        isSilentOrEmptyReplyText(reply.text) ||
        reply.aborted ||
        alreadyQueued(reply, nowMs)
      ) {
        return;
      }
      deps.outbox.submit("reply", async () => {
        const chat = deps.chatFacts(reply.sessionKey);
        const viewers = deps.chatViewers(
          reply.sessionKey,
          reply.initiatorConnId ? { initiatorConnId: reply.initiatorConnId } : undefined,
        );
        const decision = decideReplyAlert({
          sessionKey: reply.sessionKey,
          text: reply.text,
          aborted: reply.aborted,
          chatKind: chat.chatKind,
          workerSession: chat.workerSession,
          onChannel: chat.onChannel,
          startedElsewhere: chat.startedElsewhere,
          voiceCallLive: chat.voiceCallLive,
          pretend: chat.pretend,
          viewers,
        });
        if (!decision.notify) {
          return;
        }
        const tags = buildNotificationTags({
          sourceKind: "agent",
          kind: "reply",
          recipientRole: "operator",
          ...(chat.projectId ? { projectId: chat.projectId } : {}),
        });
        const result: RouteNotificationResult = await route(
          {
            kind: "reply",
            tags,
            senderName: chat.agentName,
            ...(chat.agentId ? { senderAgentId: chat.agentId } : {}),
            text: reply.text,
            chatId: reply.sessionKey,
            expectReply: false,
          },
          "normal",
          undefined,
          { now: now() },
        );
        if (result.failedChannels.length > 0) {
          deps.log.warn("reply alert delivery failed on one or more channels", {
            evt: "reply-alert-channel-failed",
            failed: result.failedChannels.map((entry) => ({ channel: entry.channel, error: entry.error })),
          });
        }
      });
    },
  };
}
