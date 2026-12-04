/**
 * Declaration reader for notification channels (D11, N-01).
 *
 * The single place the notification system, agent tools, and settings pages
 * read what a channel can do and whether it can deliver right now. Defensive
 * by design: one throwing channel cannot crash listing or routing for others.
 */

import { createSubsystemLogger } from "../logging/subsystem.js";
import type {
  NotificationAnswerMode,
  NotificationAvailability,
  NotificationChannel,
  NotificationChannelCapabilities,
  NotificationChannelDeclaration,
  NotificationDeliveryCheckContext,
} from "./contract.js";
import { getNotificationChannel, listNotificationChannels, normalizeNotificationChannelId } from "./registry.js";

const log = createSubsystemLogger("notifications");

function normalizeCapabilities(
  channelId: string,
  raw: NotificationChannelCapabilities,
): NotificationChannelCapabilities {
  const id = normalizeNotificationChannelId(raw.id || channelId);
  const modes: NotificationAnswerMode[] = [];
  const seenModes = new Set<NotificationAnswerMode>();
  for (const mode of raw.answering.modes) {
    if (!seenModes.has(mode)) {
      seenModes.add(mode);
      modes.push(mode);
    }
  }
  return {
    id,
    label: raw.label.trim() || id,
    ...(raw.description?.trim() ? { description: raw.description.trim() } : {}),
    ...(raw.hidden === true ? { hidden: true } : {}),
    addressing: raw.addressing,
    payload: {
      content: raw.payload.content,
      markdown: Boolean(raw.payload.markdown),
    },
    answering: {
      modes,
      ...(typeof raw.answering.maxOptionButtons === "number"
        ? { maxOptionButtons: raw.answering.maxOptionButtons }
        : {}),
      ...(raw.answering.buttonDispatch ? { buttonDispatch: raw.answering.buttonDispatch } : {}),
    },
    canUpdate: Boolean(raw.canUpdate),
    navigation: {
      openItem: Boolean(raw.navigation.openItem),
      openChat: Boolean(raw.navigation.openChat),
      openFreshChat: Boolean(raw.navigation.openFreshChat),
    },
    testable: Boolean(raw.testable),
  };
}

function readAvailabilitySafely(
  channel: NotificationChannel,
  context?: NotificationDeliveryCheckContext,
): NotificationAvailability {
  try {
    const result = channel.canDeliverNow(context);
    return result.ok ? { ok: true } : { ok: false, reason: result.reason || "unavailable" };
  } catch (error) {
    log.warn("notification channel availability check failed", {
      evt: "notification-availability-failed",
      channel: channel.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, reason: "availability_check_failed" };
  }
}

/** Read a single channel object's full declaration (declarations 1-6 plus live 7). */
export function readChannelDeclaration(
  channel: NotificationChannel,
  context?: NotificationDeliveryCheckContext,
): NotificationChannelDeclaration | null {
  try {
    const capabilities = normalizeCapabilities(channel.id, channel.declare(context));
    const availability = readAvailabilitySafely(channel, context);
    return { ...capabilities, availability };
  } catch (error) {
    log.warn("notification channel declaration failed", {
      evt: "notification-declaration-failed",
      channel: channel.id,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/** Read the full declaration for a registered channel id, or null when unregistered/failing. */
export function readNotificationChannelDeclaration(
  channelId: string,
  context?: NotificationDeliveryCheckContext,
): NotificationChannelDeclaration | null {
  const channel = getNotificationChannel(channelId);
  return channel ? readChannelDeclaration(channel, context) : null;
}

export type ListNotificationChannelDeclarationsOptions = NotificationDeliveryCheckContext & {
  /** Include channels marked `hidden: true` (e.g. `mcp`, `dev-fake-channel`). Default false. */
  readonly includeHidden?: boolean;
};

/** List declarations for registered notification channels (excluding `hidden` channels by default). */
export function listNotificationChannelDeclarations(
  options?: ListNotificationChannelDeclarationsOptions,
): NotificationChannelDeclaration[] {
  const includeHidden = options?.includeHidden === true;
  const effectiveContext: ListNotificationChannelDeclarationsOptions = options?.snapshotCache
    ? options
    : { ...options, snapshotCache: new Map<symbol, unknown>() };
  const out: NotificationChannelDeclaration[] = [];
  for (const channel of listNotificationChannels()) {
    const declaration = readChannelDeclaration(channel, effectiveContext);
    if (declaration && (includeHidden || !declaration.hidden)) {
      out.push(declaration);
    }
  }
  return out;
}

function declarationSortTier(declaration: NotificationChannelDeclaration): number {
  if (declaration.addressing.kind === "self-registered") {
    return declaration.addressing.unit === "browser" ? 0 : 1;
  }
  return declaration.availability.ok ? 2 : 3;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Sort notification channel declarations stably for UI pickers and API responses:
 *   1. Self-registered browser channels (`in-app`)
 *   2. Self-registered device channels (`push`)
 *   3. Configured, currently available messaging channels (alphabetically by label)
 *   4. Remaining declared plugins (alphabetically by label)
 */
export function sortNotificationChannelDeclarations(
  declarations: readonly NotificationChannelDeclaration[],
): NotificationChannelDeclaration[] {
  return [...declarations].toSorted((a, b) => {
    const tierDiff = declarationSortTier(a) - declarationSortTier(b);
    if (tierDiff !== 0) {
      return tierDiff;
    }
    const labelDiff = compareAscii(a.label.toLowerCase(), b.label.toLowerCase());
    if (labelDiff !== 0) {
      return labelDiff;
    }
    return compareAscii(a.id, b.id);
  });
}

/** Resolve a target object through the registered channel's hook when present. */
export function resolveNotificationTargetAddress(
  channelId: string,
  target: Record<string, string>,
): string | undefined {
  const channel = getNotificationChannel(channelId);
  if (!channel?.resolveTargetAddress) {
    return undefined;
  }
  try {
    const resolved = channel.resolveTargetAddress(target);
    return typeof resolved === "string" && resolved.trim() ? resolved.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Normalize an address through the registered channel's hook when present, else trim. */
export function normalizeNotificationAddress(channelId: string, address: string): string {
  const trimmed = address.trim();
  if (!trimmed) {
    return "";
  }
  const channel = getNotificationChannel(channelId);
  if (!channel?.normalizeAddress) {
    return trimmed;
  }
  try {
    const normalized = channel.normalizeAddress(trimmed);
    return typeof normalized === "string" && normalized.trim() ? normalized.trim() : trimmed;
  } catch {
    return trimmed;
  }
}

export function isNotificationChannelTestable(channelId: string, context?: NotificationDeliveryCheckContext): boolean {
  return readNotificationChannelDeclaration(channelId, context)?.testable === true;
}

export function canNotificationChannelDeliverNow(
  channelId: string,
  context?: NotificationDeliveryCheckContext,
): NotificationAvailability {
  const channel = getNotificationChannel(channelId);
  if (!channel) {
    return { ok: false, reason: "channel_not_registered" };
  }
  return readAvailabilitySafely(channel, context);
}

export function notificationChannelSupportsButtons(
  channelId: string,
  context?: NotificationDeliveryCheckContext,
): boolean {
  const declaration = readNotificationChannelDeclaration(channelId, context);
  return declaration ? declaration.answering.modes.includes("buttons") : false;
}

export function notificationChannelSupportsNativeReply(
  channelId: string,
  context?: NotificationDeliveryCheckContext,
): boolean {
  const declaration = readNotificationChannelDeclaration(channelId, context);
  return declaration ? declaration.answering.modes.includes("native-reply") : false;
}

export function notificationChannelSupportsMarkdown(
  channelId: string,
  context?: NotificationDeliveryCheckContext,
): boolean {
  return readNotificationChannelDeclaration(channelId, context)?.payload.markdown === true;
}

export function notificationChannelCanUpdate(channelId: string, context?: NotificationDeliveryCheckContext): boolean {
  return readNotificationChannelDeclaration(channelId, context)?.canUpdate === true;
}

/** First non-optional address field key for a configured channel, else the first field key. */
export function notificationChannelPrimaryAddressKey(
  declaration: Pick<NotificationChannelDeclaration, "addressing">,
): string | undefined {
  if (declaration.addressing.kind !== "configured") {
    return undefined;
  }
  const required = declaration.addressing.fields.find((field) => !field.optional);
  return required?.key ?? declaration.addressing.fields[0]?.key;
}

/** Filter registered channels by any predicate over their declarations. */
export function listNotificationChannelsWithCapability(
  predicate: (declaration: NotificationChannelDeclaration) => boolean,
  options?: ListNotificationChannelDeclarationsOptions,
): NotificationChannelDeclaration[] {
  return listNotificationChannelDeclarations(options).filter(predicate);
}
