/**
 * Shared notification-channel adapter for messaging plugins (D11, N-02).
 *
 * Wraps every registered `ChannelPlugin` with an outbound transport into a
 * `NotificationChannel` through one dynamic provider (`messaging-plugins`).
 * Every D11 declaration is derived strictly from what the plugin itself
 * reports (capabilities, outbound adapter, message-tool discovery, messaging
 * hooks, and live runtime snapshot) so no messaging channel is named in
 * notification code.
 */

import { numberedOperatorOptions, operatorChoiceAnswers, operatorOptionButtons } from "../channels/operator/choices.js";
import { listChannelPlugins } from "../channels/plugins/index.js";
import { resolveMessageActionDiscoveryForPlugin } from "../channels/plugins/message-action-discovery.js";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ChannelRuntimeSnapshot } from "../gateway/server-channels.js";
import type { InteractiveReply } from "../interactive/payload.js";
import {
  formatTextWithUrgentReason,
  type NotificationAddressField,
  type NotificationAnswerMode,
  type NotificationAvailability,
  type NotificationChannel,
  type NotificationChannelCapabilities,
  type NotificationDeliveryCheckContext,
  type NotificationDeliveryInput,
  type NotificationDeliveryRecord,
  type NotificationDeliveryResult,
  type NotificationTarget,
  type NotificationTargetFailure,
  type NotificationUpdateInput,
} from "./contract.js";
import { defaultNotificationTargetAddress, formatNotificationText } from "./formatting.js";
import { registerNotificationChannelProvider } from "./registry.js";

/** Provider id registered in the notification channel registry. */
export const MESSAGING_NOTIFICATION_PROVIDER_ID = "messaging-plugins";

/** Reply-mark symbol appended when native reply reaches the source question. */
const REPLY_MARK = "↩\uFE0E";

export type MessagingNotificationSendParams = {
  readonly channel: string;
  readonly to: string;
  readonly text: string;
  readonly subject?: string;
  readonly accountId?: string;
  readonly interactive?: InteractiveReply;
  readonly idempotencyKey?: string;
};

export type MessagingNotificationSendResult =
  | {
      readonly ok: true;
      readonly messageId?: string;
      readonly accountId?: string;
      readonly conversationId?: string;
      readonly sessionKey?: string;
    }
  | { readonly ok: false; readonly error: string };

export type MessagingNotificationEditParams = {
  readonly channel: string;
  readonly accountId?: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly text: string;
};

export type MessagingNotificationHost = {
  readonly getConfig: () => PlayerOneConfig;
  readonly getRuntimeSnapshot?: () => ChannelRuntimeSnapshot | null | undefined;
  readonly listPlugins?: () => readonly ChannelPlugin[];
  readonly send: (params: MessagingNotificationSendParams) => Promise<MessagingNotificationSendResult>;
  readonly editMessage?: (params: MessagingNotificationEditParams) => Promise<boolean>;
};

function resolvePluginTargetAddress(plugin: ChannelPlugin, target: NotificationTarget): string | undefined {
  if (typeof plugin.messaging?.resolveNotificationTarget === "function") {
    try {
      const resolved = plugin.messaging.resolveNotificationTarget(target);
      if (typeof resolved === "string" && resolved.trim()) {
        return resolved.trim();
      }
    } catch {
      // Fall back to generic target-field lookup when plugin resolver throws.
    }
  }
  return defaultNotificationTargetAddress(target);
}

function normalizePluginAddress(plugin: ChannelPlugin, address: string): string {
  const trimmed = address.trim();
  if (!trimmed) {
    return "";
  }
  if (typeof plugin.messaging?.normalizeNotificationAddress === "function") {
    try {
      const normalized = plugin.messaging.normalizeNotificationAddress(trimmed);
      if (typeof normalized === "string" && normalized.trim()) {
        return normalized.trim();
      }
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function resolveAddressFields(plugin: ChannelPlugin): readonly NotificationAddressField[] {
  const declared = plugin.messaging?.notificationAddressFields;
  if (Array.isArray(declared) && declared.length > 0) {
    return declared;
  }
  const hint = plugin.messaging?.targetResolver?.hint?.trim();
  return [
    {
      key: "to",
      label: "Recipient",
      ...(hint ? { placeholder: hint } : {}),
    },
  ];
}

function safeDefaultAccountId(plugin: ChannelPlugin, cfg: PlayerOneConfig): string | undefined {
  try {
    const id = plugin.config?.defaultAccountId?.(cfg);
    return typeof id === "string" && id.trim() ? id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function hasOutboundTransport(plugin: ChannelPlugin): boolean {
  return typeof plugin.outbound?.sendText === "function" || typeof plugin.outbound?.sendPayload === "function";
}

const HOST_CACHE_KEYS = new WeakMap<MessagingNotificationHost, { configKey: symbol; snapshotKey: symbol }>();

function getHostCacheKeys(host: MessagingNotificationHost): { configKey: symbol; snapshotKey: symbol } {
  let keys = HOST_CACHE_KEYS.get(host);
  if (!keys) {
    keys = {
      configKey: Symbol("messaging-notifications.config"),
      snapshotKey: Symbol("messaging-notifications.runtime-snapshot"),
    };
    HOST_CACHE_KEYS.set(host, keys);
  }
  return keys;
}

function readHostConfig(host: MessagingNotificationHost, context?: NotificationDeliveryCheckContext): PlayerOneConfig {
  const cache = context?.snapshotCache;
  if (!cache) {
    return host.getConfig();
  }
  const { configKey } = getHostCacheKeys(host);
  if (cache.has(configKey)) {
    return cache.get(configKey) as PlayerOneConfig;
  }
  const cfg = host.getConfig();
  cache.set(configKey, cfg);
  return cfg;
}

function readHostRuntimeSnapshot(
  host: MessagingNotificationHost,
  context?: NotificationDeliveryCheckContext,
): ChannelRuntimeSnapshot | null | undefined {
  if (!host.getRuntimeSnapshot) {
    return undefined;
  }
  const cache = context?.snapshotCache;
  if (!cache) {
    return host.getRuntimeSnapshot();
  }
  const { snapshotKey } = getHostCacheKeys(host);
  if (cache.has(snapshotKey)) {
    return cache.get(snapshotKey) as ChannelRuntimeSnapshot | null | undefined;
  }
  const snapshot = host.getRuntimeSnapshot();
  cache.set(snapshotKey, snapshot);
  return snapshot;
}

function checkPluginAvailability(
  plugin: ChannelPlugin,
  host: MessagingNotificationHost,
  context?: NotificationDeliveryCheckContext,
): NotificationAvailability {
  if (!hasOutboundTransport(plugin)) {
    return { ok: false, reason: "no_outbound_transport" };
  }

  let cfg: PlayerOneConfig;
  let accountIds: string[];
  try {
    cfg = readHostConfig(host, context);
    accountIds = plugin.config.listAccountIds(cfg);
  } catch {
    return { ok: false, reason: "config_error" };
  }

  if (!Array.isArray(accountIds) || accountIds.length === 0) {
    return { ok: false, reason: "not_configured" };
  }

  const accountId =
    context?.accountId?.trim() ||
    context?.target?.account?.trim() ||
    context?.target?.accountId?.trim() ||
    safeDefaultAccountId(plugin, cfg) ||
    accountIds[0];

  if (!accountId) {
    return { ok: false, reason: "not_configured" };
  }

  const snapshot = readHostRuntimeSnapshot(host, context);
  const accountSnap =
    snapshot?.channelAccounts?.[plugin.id]?.[accountId] ??
    (accountIds.length === 1 ? snapshot?.channels?.[plugin.id] : undefined);
  if (accountSnap) {
    if (accountSnap.enabled === false) {
      return { ok: false, reason: "account_disabled" };
    }
    if (accountSnap.configured === false) {
      return { ok: false, reason: "not_configured" };
    }
    if (accountSnap.healthState === "plugin-error" || accountSnap.healthState === "restart-exhausted") {
      return { ok: false, reason: accountSnap.lastError?.trim() || accountSnap.healthState };
    }
    return { ok: true };
  }

  // Synchronous fallback when no live runtime snapshot exists yet. Never treat
  // an async `isConfigured` Promise as truthy; fall through to `describeAccount`.
  try {
    const account = plugin.config.resolveAccount(cfg, accountId);
    if (typeof plugin.config.isEnabled === "function" && plugin.config.isEnabled(account, cfg) === false) {
      return { ok: false, reason: "account_disabled" };
    }
    if (typeof plugin.config.isConfigured === "function") {
      const configured = plugin.config.isConfigured(account, cfg);
      if (typeof configured === "boolean") {
        return configured ? { ok: true } : { ok: false, reason: "not_configured" };
      }
      if (configured && typeof (configured as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(configured).catch(() => {});
      }
    }
    if (typeof plugin.config.describeAccount === "function") {
      const described = plugin.config.describeAccount(account, cfg);
      if (described?.enabled === false) {
        return { ok: false, reason: "account_disabled" };
      }
      if (described?.configured === false) {
        return { ok: false, reason: "not_configured" };
      }
    }
  } catch {
    return { ok: false, reason: "not_configured" };
  }

  return { ok: true };
}

/** Build a D11 `NotificationChannel` backed by a messaging `ChannelPlugin`. */
export function createMessagingNotificationChannel(
  plugin: ChannelPlugin,
  host: MessagingNotificationHost,
): NotificationChannel {
  const declare = (context?: NotificationDeliveryCheckContext): NotificationChannelCapabilities => {
    const cfg = readHostConfig(host, context);
    const accountId = context?.accountId ?? context?.target?.account ?? context?.target?.accountId ?? null;
    const discovery = resolveMessageActionDiscoveryForPlugin({
      pluginId: plugin.id,
      actions: plugin.actions,
      context: { cfg, accountId },
      includeActions: true,
      includeCapabilities: true,
    });

    const hasButtonCapability =
      discovery.capabilities.includes("buttons") || discovery.capabilities.includes("interactive");
    const canSendInteractive = typeof plugin.outbound?.sendPayload === "function";
    const supportsButtons = hasButtonCapability && canSendInteractive;
    const supportsNativeReply = plugin.capabilities?.reply === true;
    const canUpdate = discovery.actions.includes("edit");
    const markdown = plugin.outbound?.chunkerMode === "markdown";
    const hidden = plugin.meta?.setupless === true;

    const modes: NotificationAnswerMode[] = [];
    if (supportsButtons) {
      modes.push("buttons");
    }
    if (supportsNativeReply) {
      modes.push("native-reply");
    }
    modes.push("text-reply");

    return {
      id: plugin.id,
      label: plugin.meta?.label?.trim() || plugin.id,
      ...(plugin.meta?.blurb ? { description: plugin.meta.blurb } : {}),
      ...(hidden ? { hidden: true } : {}),
      addressing: {
        kind: "configured",
        fields: resolveAddressFields(plugin),
        multiple: true,
      },
      payload: {
        content: "full",
        markdown,
      },
      answering: {
        modes,
      },
      canUpdate,
      navigation: {
        openItem: false,
        openChat: false,
        openFreshChat: false,
      },
      testable: hasOutboundTransport(plugin),
    };
  };

  return {
    id: plugin.id,
    declare,
    canDeliverNow: (context) => checkPluginAvailability(plugin, host, context),
    resolveTargetAddress: (target) => resolvePluginTargetAddress(plugin, target),
    normalizeAddress: (address) => normalizePluginAddress(plugin, address),
    deliver: async (input: NotificationDeliveryInput): Promise<NotificationDeliveryResult> => {
      const targets = input.targets ?? [];
      if (targets.length === 0) {
        return { ok: false, error: "no_target_configured" };
      }

      const rawBodyText =
        input.kind === "reply" && input.senderName.trim()
          ? `**${input.senderName.trim()}** replied:\n\n${input.text}`
          : input.text;
      const rawBaseText = input.context?.trim() ? `${rawBodyText}\n\n${input.context}` : rawBodyText;
      const hasChoices = operatorChoiceAnswers(input.options, input.recommendation).length > 0;
      const explain = input.expectReply && input.explainable === true;
      const numbered = hasChoices ? numberedOperatorOptions(input.options, input.recommendation) : "";
      const interactive =
        input.itemId && (hasChoices || explain)
          ? operatorOptionButtons(input.itemId, input.options, input.recommendation, {
              explain,
              ...(input.optionMeta
                ? {
                    optionMeta: input.optionMeta as Record<
                      string,
                      { icon?: string; colour?: "neutral" | "brand" | "success" | "warning" | "danger" | "info" }
                    >,
                  }
                : {}),
              channel: plugin.id,
            })
          : undefined;

      const deliveries: NotificationDeliveryRecord[] = [];
      const failedTargets: NotificationTargetFailure[] = [];

      for (let i = 0; i < targets.length; i++) {
        const target = targets[i];
        const tag = target.label
          ? `${plugin.id}[${target.label}]`
          : targets.length > 1
            ? `${plugin.id}[#${i}]`
            : plugin.id;
        const to = resolvePluginTargetAddress(plugin, target);
        if (!to) {
          failedTargets.push({ target: tag, error: "no_target_field" });
          continue;
        }

        const accountId = target.account?.trim() || target.accountId?.trim() || undefined;
        const declaration = declare({ target, accountId });
        const baseText =
          declaration.payload.content === "full"
            ? formatTextWithUrgentReason(rawBaseText, input.level, input.reason)
            : rawBaseText;
        const drawsButtons = Boolean(interactive) && declaration.answering.modes.includes("buttons");
        const choiceButtons = hasChoices && drawsButtons;
        const body = hasChoices && !choiceButtons ? `${baseText}\n\n${numbered}` : baseText;
        const marked =
          input.expectReply && !choiceButtons && declaration.answering.modes.includes("native-reply")
            ? `${body}\n\n${REPLY_MARK}`
            : body;
        const channelText = formatNotificationText(marked, declaration.payload.markdown);

        try {
          const outcome = await host.send({
            channel: plugin.id,
            to,
            text: channelText,
            ...(input.subject?.trim() ? { subject: input.subject.trim() } : {}),
            ...(accountId ? { accountId } : {}),
            ...(drawsButtons && interactive ? { interactive } : {}),
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          });
          if (outcome.ok) {
            deliveries.push({
              ...(target.label ? { targetLabel: target.label } : {}),
              ...((outcome.accountId ?? accountId) ? { accountId: outcome.accountId ?? accountId } : {}),
              conversationId: outcome.conversationId ?? to,
              ...(outcome.messageId ? { messageId: outcome.messageId } : {}),
              ...(outcome.sessionKey ? { sessionKey: outcome.sessionKey } : {}),
            });
          } else {
            failedTargets.push({ target: tag, error: outcome.error || "send_failed" });
          }
        } catch (err) {
          failedTargets.push({ target: tag, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (deliveries.length > 0) {
        return {
          ok: true,
          deliveries,
          ...(failedTargets.length > 0 ? { failedTargets } : {}),
        };
      }
      return {
        ok: false,
        error: failedTargets[0]?.error ?? "send_failed",
        ...(failedTargets.length > 0 ? { failedTargets } : {}),
      };
    },
    update: async (input: NotificationUpdateInput): Promise<boolean> => {
      if (!host.editMessage || !input.delivery.conversationId || !input.delivery.messageId) {
        return false;
      }
      return await host.editMessage({
        channel: plugin.id,
        accountId: input.delivery.accountId,
        conversationId: input.delivery.conversationId,
        messageId: input.delivery.messageId,
        text: input.text,
      });
    },
  };
}

/**
 * Register the dynamic notification-channel provider that exposes every loaded
 * outbound-capable messaging plugin as a `NotificationChannel`.
 */
export function registerMessagingNotificationChannels(host: MessagingNotificationHost): () => void {
  const listPlugins = host.listPlugins ?? listChannelPlugins;
  return registerNotificationChannelProvider(MESSAGING_NOTIFICATION_PROVIDER_ID, () =>
    listPlugins()
      .filter((plugin) => hasOutboundTransport(plugin))
      .map((plugin) => createMessagingNotificationChannel(plugin, host)),
  );
}
