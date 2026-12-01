/**
 * Contact card channel rows and target reconstruction (D1, D10, D11, N-05).
 *
 * Pure, dependency-free shared contract between contacts storage (N-05),
 * contact modes (N-06), the unified notification router (N-07), and agent
 * tools (N-09). Never imports the database or names any specific channel.
 */

import type { NotificationChannelDeclaration, NotificationTarget } from "./contract.js";
import {
  listNotificationChannelDeclarations,
  normalizeNotificationAddress,
  notificationChannelPrimaryAddressKey,
  resolveNotificationTargetAddress,
  type ListNotificationChannelDeclarationsOptions,
} from "./declarations.js";
import { normalizeNotificationChannelId } from "./registry.js";

/** Canonical address stored on marker rows and virtual rows for self-registered channels. */
export const SELF_REGISTERED_CHANNEL_ADDRESS = "self-registered";

/** Prefix for deterministic synthetic row ids of self-registered channels without a persisted order marker. */
export const SELF_REGISTERED_ROW_ID_PREFIX = "self:";

/** Build the deterministic synthetic row id for a self-registered channel (`self:<channelId>`). */
export function selfRegisteredRowId(channelId: string): string {
  return `${SELF_REGISTERED_ROW_ID_PREFIX}${normalizeNotificationChannelId(channelId)}`;
}

/** True when `id` is a synthetic self-registered card row id (`self:<channelId>`). */
export function isSelfRegisteredCardRowId(id: string): boolean {
  return id.startsWith(SELF_REGISTERED_ROW_ID_PREFIX) && id.length > SELF_REGISTERED_ROW_ID_PREFIX.length;
}

/** Extract the normalized channel id from a synthetic self-registered row id, or null. */
export function parseSelfRegisteredCardRowId(id: string): string | null {
  if (!isSelfRegisteredCardRowId(id)) {
    return null;
  }
  const channelId = normalizeNotificationChannelId(id.slice(SELF_REGISTERED_ROW_ID_PREFIX.length));
  return channelId || null;
}

/**
 * Unified channel row presented on a contact card and consumed by modes and
 * the notification router (Round 2 contract §2.3).
 */
export type ContactChannelCardRow = {
  readonly id: string;
  readonly contactId: string;
  readonly channel: string;
  readonly account: string | null;
  readonly address: string;
  readonly label: string | null;
  readonly targetMetadata?: Readonly<Record<string, string>>;
  readonly position: number;
  readonly selfRegistered: boolean;
  readonly verified: boolean;
  /** `contact_channels.verifiedBy` ("operator" for operator-vouched rows). */
  readonly verifiedBy?: string | null;
  readonly capabilities?: NotificationChannelDeclaration;
};

/** Minimal persisted row shape required to build card rows without importing DB types. */
export type PersistedContactChannelRow = {
  readonly id: string;
  readonly contactId: string;
  readonly channel: string;
  readonly account: string | null;
  readonly address: string;
  readonly label: string | null;
  readonly targetMetadata?: Readonly<Record<string, string>> | null;
  readonly position: number | null;
  readonly verified: boolean;
  readonly verifiedBy?: string | null;
};

/**
 * True when a primary-operator card row is vouched for by the operator
 * (`verified && verifiedBy === "operator"`) or is a platform self-registered
 * channel (`in-app`, `push`, etc.). Unverified or agent-filed rows on the
 * operator card never count as operator identities or delivery targets (#680 P1-1).
 */
export function isOperatorVouchedCardRow(
  row: Pick<ContactChannelCardRow, "selfRegistered" | "verified" | "verifiedBy">,
): boolean {
  return row.selfRegistered || (row.verified && row.verifiedBy === "operator");
}

/**
 * Reconstruct a `NotificationTarget` (`Record<string, string>`) from a contact
 * channel card row without naming any channel (Round 2 contract §2.3):
 *   1. Starts with any entries in `row.targetMetadata`.
 *   2. Sets the primary address key from `notificationChannelPrimaryAddressKey(declaration)`
 *      (falling back to `"address"` if no declaration is loaded) to `row.address`.
 *   3. Sets `account` when `row.account` is non-empty, and `label` when `row.label` is non-empty.
 */
export function contactRowToNotificationTarget(
  row: Pick<ContactChannelCardRow, "address" | "account" | "label"> & {
    readonly targetMetadata?: Readonly<Record<string, string>> | null;
  },
  declaration?: Pick<NotificationChannelDeclaration, "addressing"> | null,
): NotificationTarget {
  const target: NotificationTarget = {};
  if (row.targetMetadata) {
    for (const [key, value] of Object.entries(row.targetMetadata)) {
      if (typeof value === "string") {
        target[key] = value;
      }
    }
  }
  const primaryKey = (declaration ? notificationChannelPrimaryAddressKey(declaration) : undefined) ?? "address";
  target[primaryKey] = row.address;
  const account = row.account?.trim();
  if (account) {
    target.account = account;
  }
  const label = row.label?.trim();
  if (label) {
    target.label = label;
  }
  return target;
}

export const LEGACY_PRIMARY_ADDRESS_KEYS = ["chat_id", "user_id", "address", "jid", "phone", "to"] as const;
const RESERVED_TARGET_KEYS = new Set(["account", "accountId", "label"]);

export type ExtractedNotificationTargetFields = {
  readonly address: string;
  readonly account: string | null;
  readonly label: string | null;
  readonly targetMetadata: Record<string, string> | null;
};

/**
 * Extract canonical contact-channel columns (`address`, `account`, `label`,
 * `targetMetadata`) from an operator target object without naming any channel.
 *
 * When the stored/collected target key (e.g. email `to`, WhatsApp `jid`)
 * differs from the channel declaration's primary key (e.g. `address`, `phone`),
 * the stored key is retained in `targetMetadata` so `contactRowToNotificationTarget`
 * preserves both keys for existing forms and readers (P3-3).
 */
export function extractNotificationTargetFields(
  channelId: string,
  rawTarget: Readonly<Record<string, string>>,
  declaration?: Pick<NotificationChannelDeclaration, "addressing"> | null,
): ExtractedNotificationTargetFields | null {
  const normalizedChannel = normalizeNotificationChannelId(channelId);
  if (!normalizedChannel) {
    return null;
  }

  const primaryKey = declaration ? notificationChannelPrimaryAddressKey(declaration) : undefined;
  const resolvedByChannel = resolveNotificationTargetAddress(normalizedChannel, { ...rawTarget });

  let sourceKey: string | undefined;
  let rawAddress = resolvedByChannel;
  if (primaryKey && typeof rawTarget[primaryKey] === "string" && rawTarget[primaryKey].trim()) {
    sourceKey = primaryKey;
    rawAddress ??= rawTarget[primaryKey].trim();
  }
  if (!sourceKey) {
    for (const candidateKey of LEGACY_PRIMARY_ADDRESS_KEYS) {
      const candidate = rawTarget[candidateKey];
      if (typeof candidate === "string" && candidate.trim()) {
        sourceKey = candidateKey;
        rawAddress ??= candidate.trim();
        break;
      }
    }
  }
  if (!rawAddress) {
    for (const [key, value] of Object.entries(rawTarget)) {
      if (RESERVED_TARGET_KEYS.has(key)) {
        continue;
      }
      if (typeof value === "string" && value.trim()) {
        sourceKey = key;
        rawAddress = value.trim();
        break;
      }
    }
  }
  if (!rawAddress) {
    return null;
  }

  const address = normalizeNotificationAddress(normalizedChannel, rawAddress);
  if (!address) {
    return null;
  }

  const accountRaw = rawTarget.account ?? rawTarget.accountId;
  const account = typeof accountRaw === "string" && accountRaw.trim() ? accountRaw.trim() : null;
  const label = typeof rawTarget.label === "string" && rawTarget.label.trim() ? rawTarget.label.trim() : null;

  const effectivePrimaryKey = primaryKey ?? "address";
  const extra: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawTarget)) {
    if (RESERVED_TARGET_KEYS.has(key) || key === effectivePrimaryKey) {
      continue;
    }
    if (typeof value === "string" && value.trim()) {
      extra[key] = value.trim();
    }
  }

  return {
    address,
    account,
    label,
    targetMetadata: Object.keys(extra).length > 0 ? extra : null,
  };
}

/**
 * True when a notification channel declaration should be surfaced as available
 * for the contact card (P3-6): excludes `hidden` channels and unconfigured or
 * disabled plugins (`availability.ok === false`), while keeping the browser
 * (`unit: "browser"`) channel visible even when no tab is currently open.
 */
export function isAvailableNotificationChannel(declaration: NotificationChannelDeclaration): boolean {
  if (declaration.hidden) {
    return false;
  }
  if (declaration.addressing.kind === "self-registered" && declaration.addressing.unit === "browser") {
    return true;
  }
  return declaration.availability.ok;
}

/**
 * List registered notification channel declarations that are currently
 * available for the contact card (excluding hidden, unconfigured, or disabled
 * channels; P3-6).
 */
export function listAvailableNotificationChannelDeclarations(
  options?: ListNotificationChannelDeclarationsOptions,
): NotificationChannelDeclaration[] {
  return listNotificationChannelDeclarations(options).filter(isAvailableNotificationChannel);
}

/** Clean a persisted metadata JSON object into a flat string-only record, or undefined when empty. */
export function normalizeTargetMetadata(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Build the ordered `ContactChannelCardRow[]` for a contact by attaching live
 * declarations to persisted rows and, on the primary operator card, merging
 * self-registered channels (`addressing.kind === "self-registered"`, `!hidden`).
 */
export function buildContactCardChannelRows(params: {
  readonly contactId: string;
  readonly isOperatorCard: boolean;
  readonly persistedRows: readonly PersistedContactChannelRow[];
  readonly declarations?: readonly NotificationChannelDeclaration[];
}): ContactChannelCardRow[] {
  const declarations = params.declarations ?? listNotificationChannelDeclarations();
  const declarationById = new Map<string, NotificationChannelDeclaration>();
  for (const declaration of declarations) {
    declarationById.set(normalizeNotificationChannelId(declaration.id), declaration);
  }

  const rows: ContactChannelCardRow[] = [];
  const persistedSelfRegisteredChannels = new Set<string>();
  let maxPosition = -1;

  for (let index = 0; index < params.persistedRows.length; index += 1) {
    const persisted = params.persistedRows[index];
    const channelId = normalizeNotificationChannelId(persisted.channel);
    const capabilities = declarationById.get(channelId);
    const selfRegistered =
      persisted.address === SELF_REGISTERED_CHANNEL_ADDRESS || capabilities?.addressing.kind === "self-registered";
    if (selfRegistered) {
      persistedSelfRegisteredChannels.add(channelId);
    }
    const position =
      typeof persisted.position === "number" && Number.isFinite(persisted.position) ? persisted.position : index;
    if (position > maxPosition) {
      maxPosition = position;
    }
    const targetMetadata = normalizeTargetMetadata(persisted.targetMetadata);
    rows.push({
      id: persisted.id,
      contactId: persisted.contactId,
      channel: channelId,
      account: persisted.account,
      address: selfRegistered ? SELF_REGISTERED_CHANNEL_ADDRESS : persisted.address,
      label: persisted.label,
      ...(targetMetadata ? { targetMetadata } : {}),
      position,
      selfRegistered,
      verified: selfRegistered ? true : persisted.verified,
      ...(persisted.verifiedBy !== undefined ? { verifiedBy: persisted.verifiedBy } : {}),
      ...(capabilities ? { capabilities } : {}),
    });
  }

  if (params.isOperatorCard) {
    let nextPosition = maxPosition + 1;
    for (const declaration of declarations) {
      if (declaration.addressing.kind !== "self-registered" || !isAvailableNotificationChannel(declaration)) {
        continue;
      }
      const channelId = normalizeNotificationChannelId(declaration.id);
      if (persistedSelfRegisteredChannels.has(channelId)) {
        continue;
      }
      rows.push({
        id: selfRegisteredRowId(channelId),
        contactId: params.contactId,
        channel: channelId,
        account: null,
        address: SELF_REGISTERED_CHANNEL_ADDRESS,
        label: null,
        position: nextPosition++,
        selfRegistered: true,
        verified: true,
        capabilities: declaration,
      });
    }
  }

  return rows;
}
