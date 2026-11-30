import { PRODUCT_NAME } from "../canon/product-name.js";
import { type PushProviderFamily, pushFamilyOf } from "../infra/push-apps.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { NotificationLevel } from "../notifications/contract.js";
import type { ChatKind } from "../sessions/session-kind.js";
import {
  buildApnsPushMessage,
  buildFcmPushMessage,
  type PushInstanceFacts,
  type PushNotification,
  type PushRequestShape,
} from "./notification.js";
import type { PushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome } from "./providers.js";
import { type ChatViewer, decideReplyPush } from "./reply-decision.js";

/**
 * Phone notifications for the Sidekick apps: who is told what, and when.
 *
 * Two things reach a phone: an agent's finished reply in a chat nobody is
 * looking at (`replyFinished`, called from the chat `final` event), and an
 * operator request or an urgent notice (`operatorRequest`, called by the
 * operator channel's push adapter). Both only queue work on the outbox and
 * return: gathering the facts, deciding and sending all happen later, off the
 * path that produced the reply.
 *
 * Every effect is a dep: the store, the senders, the chat catalogue, the live
 * connections and the clock. The rules themselves are pure and live beside
 * this file (`reply-decision.ts`, `notification.ts`).
 */

/** What the catalogue and the roster say about a chat, gathered once per reply. */
export type PushChatFacts = {
  chatKind: ChatKind;
  /** The agent's name, which is the notification's title. */
  agentName: string;
  onChannel: boolean;
  /** Another instance started the chat (the catalogue's shared and team rooms). */
  startedElsewhere: boolean;
  voiceCallLive: boolean;
};

export type PushServiceLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type PushServiceDeps = {
  listRegistrations: () => Promise<PushRegistration[]>;
  /** Drop the row that holds this token: the provider said it is gone. */
  pruneToken: (registration: Pick<PushRegistration, "token" | "kind">) => Promise<boolean>; // secret-scan-ok: the caller's value passed on, no literal
  providers: PushProviders;
  outbox: PushOutbox;
  chatFacts: (sessionKey: string) => PushChatFacts;
  /** Live chat-client connections that have this chat open, with the person signed in on each when known. */
  chatViewers: (sessionKey: string) => ChatViewer[];
  /** How many chats hold something unread; undefined when the catalogue cannot say. */
  unreadChatCount: () => number | undefined;
  instanceOrigin: () => string | undefined;
  allowPreviews: () => boolean;
  now: () => number;
  log: PushServiceLogger;
};

export type FinishedReply = {
  sessionKey: string;
  runId: string;
  /** The reply's visible text: the assistant's own words, never tool output. */
  text: string;
  aborted: boolean;
};

export type OperatorPushRequest = {
  requestId?: string;
  /** Additive inbox item id (same value as `requestId`). */
  itemId?: string;
  kind: "request" | "notice" | "test";
  /** Additive priority level (`urgent`, `normal`, `low`). */
  level?: NotificationLevel;
  /** Additive Urgent reason line (privacy-gated by `notification.ts`). */
  reason?: string;
  /** Who asks: the agent's name, or the product's for a request from no agent. */
  title: string;
  /** The chat that asked, when one did. */
  chatId?: string;
  /** The question or the notice, for a phone that may show its first line. */
  previewSource?: string;
  /** For a question: whether it offers options, and which, so the phone can answer from the banner. */
  request?: PushRequestShape;
};

export type PushTestResult = {
  kind: PushRegistration["kind"];
  appId: PushRegistration["appId"];
  ok: boolean;
  /** How it went out, when a provider is configured. */
  transport?: "direct" | "relay";
  status?: number;
  /** The provider's reason for a refusal, or `not-configured`. */
  reason?: string;
};

export type PushService = {
  /** A reply finished. Returns at once; never throws. */
  replyFinished: (reply: FinishedReply) => void;
  /** An operator request or notice was raised. Returns at once; false when no phone is registered. */
  operatorRequest: (request: OperatorPushRequest) => Promise<boolean>;
  /** Whether any phone is registered at all. */
  hasRegistrations: () => Promise<boolean>;
  /** Send a test notification to every token this device registered, and wait for the providers' answers. */
  sendTest: (deviceId: string) => Promise<PushTestResult[]>;
  /** One line saying which providers are configured, for the gateway's start. */
  logProviders: () => Promise<void>;
};

/** How long a finished run is remembered, so the same reply is never notified twice. */
const RECENT_REPLY_TTL_MS = 10 * 60_000;
const RECENT_REPLY_MAX = 512;
export const PUSH_NOT_CONFIGURED_REASON = "not-configured";

export function createPushService(deps: PushServiceDeps): PushService {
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

  const instanceFacts = (): PushInstanceFacts => ({
    instanceOrigin: deps.instanceOrigin(),
    allowPreviews: deps.allowPreviews(),
    nowMs: deps.now(),
  });

  /** One send to one phone. A token the provider calls gone is dropped from the store. */
  const sendOne = async (
    registration: PushRegistration,
    notification: PushNotification,
    facts: PushInstanceFacts,
  ): Promise<PushSendOutcome | { ok: false; unconfigured: true; error: string }> => {
    const family: PushProviderFamily = pushFamilyOf(registration.kind);
    const sender = await deps.providers.resolve(family);
    if (!sender.ok) {
      return { ok: false, unconfigured: true, error: sender.error };
    }
    const message =
      family === "apns"
        ? buildApnsPushMessage(notification, registration, facts)
        : buildFcmPushMessage(notification, registration, facts);
    const outcome = await sender.value.send(registration, message);
    if (!outcome.ok) {
      const pruned = outcome.gone ? await deps.pruneToken(registration) : false;
      deps.log.warn("phone notification refused by the provider", {
        evt: "push-refused",
        device: registration.deviceId,
        kind: registration.kind,
        transport: outcome.transport,
        status: outcome.status,
        reason: (outcome.reason ?? "").slice(0, 120),
        pruned,
      });
    }
    return outcome;
  };

  /** Send one notification to several phones at once: one slow phone does not hold the others. */
  const sendAll = async (targets: readonly PushRegistration[], notification: PushNotification): Promise<void> => {
    const facts = instanceFacts();
    const results = await Promise.allSettled(
      targets.map(async (registration) => await sendOne(registration, notification, facts)),
    );
    const thrown = results.find((result) => result.status === "rejected");
    if (thrown) {
      // The outbox logs and counts it; the phones that were reached are not unsent by it.
      throw thrown.reason instanceof Error ? thrown.reason : new Error(String(thrown.reason));
    }
  };

  return {
    replyFinished: (reply) => {
      // The cheapest refusals happen here, before anything is queued.
      if (!reply.sessionKey || !reply.text.trim() || reply.aborted || alreadyQueued(reply, deps.now())) {
        return;
      }
      deps.outbox.submit("reply", async () => {
        const registrations = await deps.listRegistrations();
        if (registrations.length === 0) {
          return;
        }
        const chat = deps.chatFacts(reply.sessionKey);
        // A phone app has no browser session to name its person by; its registration does.
        const userByDevice = new Map(registrations.map((row) => [row.deviceId, row.userId] as const));
        const viewers = deps.chatViewers(reply.sessionKey).map((viewer) => ({
          ...viewer,
          userId: viewer.userId ?? (viewer.deviceId ? (userByDevice.get(viewer.deviceId) ?? null) : null),
        }));
        const decision = decideReplyPush({
          text: reply.text,
          aborted: reply.aborted,
          chatKind: chat.chatKind,
          onChannel: chat.onChannel,
          startedElsewhere: chat.startedElsewhere,
          voiceCallLive: chat.voiceCallLive,
          viewers,
          registrations,
        });
        if (!decision.notify) {
          return;
        }
        const badge = deps.unreadChatCount();
        await sendAll(decision.targets, {
          kind: "reply",
          title: chat.agentName,
          chatId: reply.sessionKey,
          previewSource: reply.text,
          // A count of none while a reply is being announced would clear the badge it should raise.
          ...(typeof badge === "number" && badge > 0 ? { badge } : {}),
        });
      });
    },

    operatorRequest: async (request) => {
      const registrations = await deps.listRegistrations();
      if (registrations.length === 0) {
        return false;
      }
      deps.outbox.submit(request.kind, async () => {
        await sendAll(registrations, {
          kind: request.kind,
          title: request.title,
          ...(request.requestId ? { requestId: request.requestId } : {}),
          ...(request.itemId ? { itemId: request.itemId } : {}),
          ...(request.level ? { level: request.level } : {}),
          ...(request.reason ? { reason: request.reason } : {}),
          ...(request.chatId ? { chatId: request.chatId } : {}),
          ...(request.previewSource ? { previewSource: request.previewSource } : {}),
          ...(request.kind === "request" && request.request ? { request: request.request } : {}),
        });
      });
      return true;
    },

    hasRegistrations: async () => (await deps.listRegistrations()).length > 0,

    sendTest: async (deviceId) => {
      const own = (await deps.listRegistrations()).filter((registration) => registration.deviceId === deviceId);
      const facts = instanceFacts();
      return await Promise.all(
        own.map(async (registration): Promise<PushTestResult> => {
          const base = { kind: registration.kind, appId: registration.appId };
          try {
            const outcome = await sendOne(registration, { kind: "test", title: PRODUCT_NAME }, facts);
            if ("unconfigured" in outcome) {
              return { ...base, ok: false, reason: PUSH_NOT_CONFIGURED_REASON };
            }
            return outcome.ok
              ? { ...base, ok: true, transport: outcome.transport }
              : { ...base, ok: false, transport: outcome.transport, status: outcome.status, reason: outcome.reason };
          } catch (err) {
            return { ...base, ok: false, reason: err instanceof Error ? err.message : String(err) };
          }
        }),
      );
    },

    logProviders: async () => {
      const [apns, fcm] = await Promise.all([deps.providers.resolve("apns"), deps.providers.resolve("fcm")]);
      const say = (resolution: typeof apns) => (resolution.ok ? resolution.value.transport : "off");
      deps.log.info("phone notification providers", {
        evt: "push-providers",
        apns: say(apns),
        fcm: say(fcm),
        ...(apns.ok ? {} : { apnsWhy: apns.error }),
        ...(fcm.ok ? {} : { fcmWhy: fcm.error }),
      });
    },
  };
}
