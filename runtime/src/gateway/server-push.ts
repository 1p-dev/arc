import { resolveOwnAgentName } from "../agents/agent-name.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import { sessionIndexCount } from "../chat-catalog/session-index.js";
import { loadConfig } from "../config/config.js";
import { listPushRegistrations, peekPushRegistrationCount, prunePushToken } from "../infra/push-registrations.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  createPhoneNotificationChannel,
  registerNotificationChannel,
  type NotificationDeliveryInput,
} from "../notifications/index.js";
import { createPushOutbox } from "../push/outbox.js";
import { setProcessPushService } from "../push/process.js";
import { createPushProviders } from "../push/providers.js";
import { createPushService, type OperatorPushRequest, type PushService } from "../push/service.js";
import { resolveAgentIdFromSessionKey } from "../routing/session-key.js";
import { resolvePublicOrigin } from "./public-url.js";

/**
 * The gateway's half of the phone notifications: builds `PushService`, puts it
 * where `push.*` handlers find it, and registers the `push`
 * `NotificationChannel` so all phone deliveries (questions, notices, and reply
 * alerts) flow through the unified notification router (N-04, N-07, N-10).
 */

const log = createSubsystemLogger("push");

/** How many of the person's own chats hold an unread reply, as the sidebar counts them. */
function unreadChatCount(): number | undefined {
  try {
    return sessionIndexCount({ unread: true, isArchived: false, kinds: ["chat"] });
  } catch {
    return undefined;
  }
}

/**
 * Map a unified `NotificationDeliveryInput` into the push service's request.
 *
 * The push title is always the agent's own name or `PRODUCT_NAME` — never a
 * chat title or free-form `senderName`. Today's wire `kind` (`reply`,
 * `request`, or `notice`, including `notice` for operator test sends), Android
 * channels, APNs categories, and collapse ids are kept intact while newer apps
 * read additive `itemId`, `level`, and privacy-gated `reason`.
 */
export function buildPhoneOperatorPushRequest(
  input: NotificationDeliveryInput,
  resolveAgentName: (agentId: string) => string | undefined,
): OperatorPushRequest {
  const agentId =
    input.senderAgentId ??
    (input.tags.includes("source:agent") && input.chatId ? resolveAgentIdFromSessionKey(input.chatId) : undefined);
  const title = (agentId && resolveAgentName(agentId)) || PRODUCT_NAME;
  const kind: OperatorPushRequest["kind"] =
    input.kind === "reply" ? "reply" : input.expectReply ? "request" : "notice";
  return {
    ...(input.itemId ? { requestId: input.itemId, itemId: input.itemId } : {}),
    kind,
    level: input.level,
    ...(input.reason ? { reason: input.reason } : {}),
    title,
    ...(input.chatId ? { chatId: input.chatId } : {}),
    // The question, notice, or reply prose alone: a request's context can run to paragraphs and is not a first line.
    previewSource: input.text,
    // What the phone needs to answer from the banner: the item's own options, or that it wants words.
    ...(input.expectReply
      ? {
          request: input.options?.length
            ? { kind: "choice" as const, options: [...input.options] }
            : { kind: "text" as const },
        }
      : {}),
  };
}

/**
 * Start the phone notifications for this gateway: build the service, put it
 * where the `push.*` handlers find it, and register the phone notification
 * channel. Starting again replaces both, so an in-process restart is safe.
 */
export function startGatewayPush(): PushService {
  const service = createPushService({
    listRegistrations: async () => await listPushRegistrations(),
    pruneToken: async ({ token, kind }) => await prunePushToken({ token, kind }),
    providers: createPushProviders({ loadGatewayConfig: () => loadConfig().gateway }),
    outbox: createPushOutbox({ log }),
    unreadChatCount,
    instanceOrigin: () => resolvePublicOrigin(),
    allowPreviews: () => loadConfig().gateway?.push?.allowPreviews === true,
    now: Date.now,
    log,
  });
  setProcessPushService(service);
  registerNotificationChannel(
    createPhoneNotificationChannel({
      hasPhone: () => (peekPushRegistrationCount() ?? 0) > 0,
      notify: async (input) =>
        await service.operatorRequest(
          buildPhoneOperatorPushRequest(input, (agentId) => resolveOwnAgentName(loadConfig(), agentId)),
        ),
    }),
  );
  // One line per start saying what can be sent and why not; it also reads the
  // registrations once, so the router knows whether a phone is there.
  void Promise.all([service.logProviders(), service.hasRegistrations()]).catch((err: unknown) => {
    log.warn("phone notification start check failed", {
      evt: "push-start-failed",
      error: err instanceof Error ? err.message : String(err),
    });
  });
  return service;
}
