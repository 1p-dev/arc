import { PRODUCT_NAME } from "../canon/product-name.js";
import { type PushProviderFamily, pushFamilyOf } from "../infra/push-apps.js";
import type { PushRegistration } from "../infra/push-registrations.js";
import type { NotificationKind, NotificationLevel } from "../notifications/contract.js";
import {
  buildApnsPushMessage,
  buildFcmPushMessage,
  type PushInstanceFacts,
  type PushNotification,
  type PushRequestShape,
} from "./notification.js";
import type { PushOutbox } from "./outbox.js";
import type { PushProviders, PushSendOutcome } from "./providers.js";

/**
 * Phone notifications for the Sidekick apps: transport and delivery for the
 * phone `NotificationChannel` (`notifications/phone.ts`, N-04, N-10).
 *
 * Every phone notification — questions, notices, and unread reply alerts —
 * enters through the unified notification router (`notifications/router.ts`)
 * and lands here via `operatorRequest`, which queues onto the bounded outbox
 * and returns at once.
 *
 * Every effect is a dep: the store, the senders, the unread counter and the
 * clock. The wire formatting is pure and lives beside this file
 * (`notification.ts`).
 */

export type PushServiceLogger = {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
};

export type PushServiceDeps = {
  listRegistrations: () => Promise<PushRegistration[]>;
  /** Live Activity tokens, when present, so device status reflects phones that registered one. */
  listLiveActivities?: () => Promise<Array<Pick<PushRegistration, "deviceId" | "kind">>>;
  /** Drop the row that holds this token: the provider said it is gone. */
  pruneToken: (registration: Pick<PushRegistration, "token" | "kind">) => Promise<boolean>; // secret-scan-ok: the caller's value passed on, no literal
  providers: PushProviders;
  outbox: PushOutbox;
  /** How many chats hold something unread (used as the badge on `reply` pushes); undefined when unknown. */
  unreadChatCount: () => number | undefined;
  instanceOrigin: () => string | undefined;
  allowPreviews: () => boolean;
  now: () => number;
  log: PushServiceLogger;
};

export type OperatorPushRequest = {
  requestId?: string;
  /** Inbox item id (same value as `requestId`). Absent for non-inbox reply alerts and tests. */
  itemId?: string;
  /** Web path that opens this inbox entry in Live arc (`/apps/arc/arc-live?entry=<itemId>`). Absent on `reply` and `test`. */
  webPath?: string;
  kind: NotificationKind;
  /** Priority level (`urgent`, `normal`, `low`). */
  level?: NotificationLevel;
  /** One-line Urgent reason (privacy-gated by `notification.ts`). */
  reason?: string;
  /** Who asks or replied: the agent's name, or the product's for a request from no agent. */
  title: string;
  /** The chat that asked or replied, when one did. */
  chatId?: string;
  /** The question, notice, or reply prose, for a phone that may show its first line. */
  previewSource?: string;
  /** For a question or approval: whether it offers options, and which, so the phone can answer from the banner. */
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

export type DevicePushStatus = "ready" | "not-configured";

export type PushService = {
  /** Queue a routed notification (request, notice, or reply). Returns at once; false when no phone is registered. */
  operatorRequest: (request: OperatorPushRequest) => Promise<boolean>;
  /** Whether any phone is registered at all. */
  hasRegistrations: () => Promise<boolean>;
  /** Send a test notification to every token this device registered, and wait for the providers' answers. */
  sendTest: (deviceId: string) => Promise<PushTestResult[]>;
  /** One line saying which providers are configured, for the gateway's start. */
  logProviders: () => Promise<void>;
  /** Per-device push delivery status for devices that registered a push token. */
  devicePushStatus: () => Promise<Map<string, DevicePushStatus>>;
};

export const PUSH_NOT_CONFIGURED_REASON = "not-configured";
const MAX_UNCONFIGURED_LOGGED = 512;

export function createPushService(deps: PushServiceDeps): PushService {
  /** `${deviceId}:${family}` keys already warned about while their family is off. */
  const unconfiguredLogged = new Set<string>();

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
    const familyKey = `${registration.deviceId}:${family}`;
    const sender = await deps.providers.resolve(family);
    if (!sender.ok) {
      if (!unconfiguredLogged.has(familyKey)) {
        if (unconfiguredLogged.size >= MAX_UNCONFIGURED_LOGGED) {
          const oldest = unconfiguredLogged.values().next().value;
          if (oldest !== undefined) {
            unconfiguredLogged.delete(oldest);
          }
        }
        unconfiguredLogged.add(familyKey);
        deps.log.warn("phone notification skipped: push family is not configured", {
          evt: "push-family-off",
          device: registration.deviceId,
          family,
          kind: registration.kind,
          reason: sender.error.slice(0, 200),
        });
      }
      return { ok: false, unconfigured: true, error: sender.error };
    }
    unconfiguredLogged.delete(familyKey);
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
    operatorRequest: async (request) => {
      const registrations = await deps.listRegistrations();
      if (registrations.length === 0) {
        return false;
      }
      deps.outbox.submit(request.kind, async () => {
        const badge = request.kind === "reply" ? deps.unreadChatCount() : undefined;
        await sendAll(registrations, {
          kind: request.kind,
          title: request.title,
          ...(request.requestId ? { requestId: request.requestId } : {}),
          ...(request.itemId ? { itemId: request.itemId } : {}),
          ...(request.webPath ? { webPath: request.webPath } : {}),
          ...(request.level ? { level: request.level } : {}),
          ...(request.reason ? { reason: request.reason } : {}),
          ...(request.chatId ? { chatId: request.chatId } : {}),
          ...(request.previewSource ? { previewSource: request.previewSource } : {}),
          // A count of none while a reply is being announced would clear the badge it should raise.
          ...(typeof badge === "number" && badge > 0 ? { badge } : {}),
          ...((request.kind === "question" || request.kind === "approval") && request.request
            ? { request: request.request }
            : {}),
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

    devicePushStatus: async () => {
      const [registrations, activities] = await Promise.all([
        deps.listRegistrations(),
        deps.listLiveActivities ? deps.listLiveActivities() : Promise.resolve([]),
      ]);
      const familiesByDevice = new Map<string, Set<PushProviderFamily>>();
      for (const row of [...registrations, ...activities]) {
        const family = pushFamilyOf(row.kind);
        let families = familiesByDevice.get(row.deviceId);
        if (!families) {
          families = new Set();
          familiesByDevice.set(row.deviceId, families);
        }
        families.add(family);
      }
      if (familiesByDevice.size === 0) {
        return new Map();
      }
      const needed = new Set<PushProviderFamily>();
      for (const families of familiesByDevice.values()) {
        for (const family of families) {
          needed.add(family);
        }
      }
      const configured = new Map<PushProviderFamily, boolean>();
      await Promise.all(
        [...needed].map(async (family) => {
          const sender = await deps.providers.resolve(family);
          configured.set(family, sender.ok);
        }),
      );
      const result = new Map<string, DevicePushStatus>();
      for (const [deviceId, families] of familiesByDevice) {
        const allReady = [...families].every((family) => configured.get(family) === true);
        result.set(deviceId, allReady ? "ready" : "not-configured");
      }
      return result;
    },
  };
}
