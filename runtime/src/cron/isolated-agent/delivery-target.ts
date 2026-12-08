import { resolveWhatsAppAccount } from "../../../extensions/whatsapp/api.js";
import type { ChannelId } from "../../channels/plugins/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveAgentMainSessionKey, resolveStorePath, SessionStore } from "../../config/sessions.js";
import { resolveOutboundChannelPlugin } from "../../infra/outbound/channel-resolution.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { maybeResolveIdLikeTarget } from "../../infra/outbound/target-resolver.js";
import type { OutboundChannel } from "../../infra/outbound/targets.js";
import { resolveOutboundTarget, resolveSessionDeliveryTarget } from "../../infra/outbound/targets.js";
import { readChannelAllowFromStoreSync } from "../../pairing/pairing-store.js";
import { normalizeWhatsAppTarget } from "../../plugin-sdk/whatsapp-shared.js";
import { buildChannelAccountBindings } from "../../routing/bindings.js";
import { normalizeAccountId, normalizeAgentId } from "../../routing/session-key.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import { formatMissingDeliveryChannelError, sanitizeDeliveryChannelId } from "./missing-delivery-channel.js";

export type DeliveryTargetResolution =
  | {
      ok: true;
      channel: Exclude<OutboundChannel, "none">;
      to: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
    }
  | {
      ok: false;
      channel?: Exclude<OutboundChannel, "none">;
      to?: string;
      accountId?: string;
      threadId?: string | number;
      mode: "explicit" | "implicit";
      /** True when the delivery channel isn't loaded or set up on this Arc. */
      channelNotSetUp?: boolean;
      error: Error;
    };

export async function resolveDeliveryTarget(
  cfg: PlayerOneConfig,
  agentId: string,
  jobPayload: {
    channel?: "last" | ChannelId;
    to?: string;
    /** Explicit accountId from job.delivery — overrides session-derived and binding-derived values. */
    accountId?: string;
    sessionKey?: string;
    /**
     * Where a job that named NO channel and NO recipient may take its
     * destination from.
     *
     * "any-recent-conversation" (the default, and what the webhook and
     * failure-alert callers want) lets an unnamed target fall back to the
     * agent's main session and then to the instance's configured channel.
     *
     * "bound-session" allows only the conversation the job itself is bound
     * to. A scheduled task that named no target must not inherit whichever
     * conversation the agent happened to speak in last: that posts a private
     * answer into an unrelated chat (#532), and on a single-channel instance
     * it happens without any error at all.
     */
    implicitTargetScope?: "any-recent-conversation" | "bound-session";
  },
): Promise<DeliveryTargetResolution> {
  const requestedChannel = typeof jobPayload.channel === "string" ? jobPayload.channel : "last";
  const explicitTo = typeof jobPayload.to === "string" ? jobPayload.to : undefined;
  const allowMismatchedLastTo = requestedChannel === "last";

  // When a job explicitly names a channel that isn't registered on this Arc
  // (e.g., an extension channel from another Arc's backup), report it directly
  // instead of dropping it to undefined and falling back to another channel.
  const rawRequestedChannel = typeof jobPayload.channel === "string" ? jobPayload.channel.trim() : "";
  if (rawRequestedChannel && rawRequestedChannel.toLowerCase() !== "last") {
    const normalizedExplicit = normalizeMessageChannel(rawRequestedChannel);
    if (
      normalizedExplicit !== INTERNAL_MESSAGE_CHANNEL &&
      (!normalizedExplicit || !isDeliverableMessageChannel(normalizedExplicit))
    ) {
      const missingChannel = sanitizeDeliveryChannelId(normalizedExplicit ?? rawRequestedChannel);
      const explicitAccount =
        typeof jobPayload.accountId === "string" && jobPayload.accountId.trim()
          ? jobPayload.accountId.trim()
          : undefined;
      return {
        ok: false,
        channel: missingChannel as Exclude<OutboundChannel, "none"> | undefined,
        to: undefined,
        accountId: explicitAccount,
        threadId: undefined,
        mode: "explicit",
        channelNotSetUp: true,
        error: new Error(formatMissingDeliveryChannelError(missingChannel)),
      };
    }
  }

  const sessionCfg = cfg.session;
  const mainSessionKey = resolveAgentMainSessionKey({ cfg, agentId });
  const storePath = resolveStorePath(sessionCfg?.store, { agentId });

  // Look up thread-specific session first (e.g. agent:main:main:thread:1234),
  // then fall back to the main session entry. Point reads -- no whole-map load.
  // The main-session fall-back is skipped for a bound-session scope: there the
  // job's own conversation is the only destination it may claim.
  const boundSessionOnly = jobPayload.implicitTargetScope === "bound-session";
  const threadSessionKey = jobPayload.sessionKey?.trim();
  const threadEntry = threadSessionKey ? SessionStore.get(storePath, threadSessionKey) : undefined;
  const main = boundSessionOnly ? threadEntry : (threadEntry ?? SessionStore.get(storePath, mainSessionKey));

  const preliminary = resolveSessionDeliveryTarget({
    entry: main,
    requestedChannel,
    explicitTo,
    allowMismatchedLastTo,
  });

  let fallbackChannel: Exclude<OutboundChannel, "none"> | undefined;
  let channelResolutionError: Error | undefined;
  if (!preliminary.channel) {
    if (preliminary.lastChannel) {
      fallbackChannel = preliminary.lastChannel;
    } else if (boundSessionOnly) {
      channelResolutionError = new Error(
        "This scheduled task named no delivery channel, and the conversation it belongs to cannot receive one. " +
          "Set delivery.channel (and delivery.to) explicitly, or bind the task to a chat and read the answer there.",
      );
    } else {
      try {
        const selection = await resolveMessageChannelSelection({ cfg });
        fallbackChannel = selection.channel;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        channelResolutionError = new Error(
          `${detail} Set delivery.channel explicitly or use a main session with a previous channel.`,
        );
      }
    }
  }

  const resolved = fallbackChannel
    ? resolveSessionDeliveryTarget({
        entry: main,
        requestedChannel,
        explicitTo,
        fallbackChannel,
        allowMismatchedLastTo,
        mode: preliminary.mode,
      })
    : preliminary;

  const channel = resolved.channel ?? fallbackChannel;
  const mode = resolved.mode as "explicit" | "implicit";
  let toCandidate = resolved.to;

  // Prefer an explicit accountId from the job's delivery config (set via
  // --account on cron add/edit). Fall back to the session's lastAccountId,
  // then to the agent's bound account from bindings config.
  const explicitAccountId =
    typeof jobPayload.accountId === "string" && jobPayload.accountId.trim() ? jobPayload.accountId.trim() : undefined;
  let accountId = explicitAccountId ?? resolved.accountId;
  if (!accountId && channel) {
    const bindings = buildChannelAccountBindings(cfg);
    const byAgent = bindings.get(channel);
    const boundAccounts = byAgent?.get(normalizeAgentId(agentId));
    if (boundAccounts && boundAccounts.length > 0) {
      accountId = boundAccounts[0];
    }
  }

  // job.delivery.accountId takes highest precedence — explicitly set by the job author.
  if (jobPayload.accountId) {
    accountId = jobPayload.accountId;
  }

  // Carry threadId when it was explicitly set (from :topic: parsing or config)
  // or when delivering to the same recipient as the session's last conversation.
  // Session-derived threadIds are dropped when the target differs to prevent
  // stale thread IDs from leaking to a different chat.
  const threadId =
    resolved.threadId && (resolved.threadIdExplicit || (resolved.to && resolved.to === resolved.lastTo))
      ? resolved.threadId
      : undefined;

  if (!channel) {
    return {
      ok: false,
      channel: undefined,
      to: undefined,
      accountId,
      threadId,
      mode,
      error:
        channelResolutionError ?? new Error("Channel is required when delivery.channel=last has no previous channel."),
    };
  }

  if (channel !== INTERNAL_MESSAGE_CHANNEL && !resolveOutboundChannelPlugin({ channel, cfg })) {
    return {
      ok: false,
      channel,
      to: undefined,
      accountId,
      threadId,
      mode,
      channelNotSetUp: true,
      error: new Error(formatMissingDeliveryChannelError(channel)),
    };
  }

  let allowFromOverride: string[] | undefined;
  if (channel === "whatsapp") {
    const resolvedAccountId = normalizeAccountId(accountId);
    const configuredAllowFromRaw = resolveWhatsAppAccount({ cfg, accountId: resolvedAccountId }).allowFrom ?? [];
    const configuredAllowFrom = configuredAllowFromRaw
      .map((entry) => entry.trim())
      .filter((entry) => entry && entry !== "*")
      .map((entry) => normalizeWhatsAppTarget(entry))
      .filter((entry): entry is string => Boolean(entry));
    const storeAllowFrom = readChannelAllowFromStoreSync("whatsapp", process.env, resolvedAccountId)
      .map((entry) => normalizeWhatsAppTarget(entry))
      .filter((entry): entry is string => Boolean(entry));
    allowFromOverride = [...new Set([...configuredAllowFrom, ...storeAllowFrom])];

    if (toCandidate && mode === "implicit" && allowFromOverride.length > 0) {
      const normalizedCurrentTarget = normalizeWhatsAppTarget(toCandidate);
      if (!normalizedCurrentTarget || !allowFromOverride.includes(normalizedCurrentTarget)) {
        toCandidate = allowFromOverride[0];
      }
    }
  }

  const docked = resolveOutboundTarget({
    channel,
    to: toCandidate,
    cfg,
    accountId,
    mode,
    allowFrom: allowFromOverride,
  });
  if (!docked.ok) {
    return {
      ok: false,
      channel,
      to: undefined,
      accountId,
      threadId,
      mode,
      error: docked.error,
    };
  }
  const idLikeTarget = await maybeResolveIdLikeTarget({
    cfg,
    channel,
    input: docked.to,
    accountId,
  });
  return {
    ok: true,
    channel,
    to: idLikeTarget?.to ?? docked.to,
    accountId,
    threadId,
    mode,
  };
}
