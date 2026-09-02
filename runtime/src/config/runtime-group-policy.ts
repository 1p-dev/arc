import type { GroupPolicy } from "./types.base.js";

export type RuntimeGroupPolicyResolution = {
  groupPolicy: GroupPolicy;
  providerMissingFallbackApplied: boolean;
};

export type RuntimeGroupPolicyParams = {
  providerConfigPresent: boolean;
  groupPolicy?: GroupPolicy;
  defaultGroupPolicy?: GroupPolicy;
  configuredFallbackPolicy?: GroupPolicy;
  missingProviderFallbackPolicy?: GroupPolicy;
};

export function resolveRuntimeGroupPolicy(
  params: RuntimeGroupPolicyParams,
): RuntimeGroupPolicyResolution {
  const configuredFallbackPolicy = params.configuredFallbackPolicy ?? "open";
  const missingProviderFallbackPolicy = params.missingProviderFallbackPolicy ?? "allowlist";
  const groupPolicy = params.providerConfigPresent
    ? (params.groupPolicy ?? params.defaultGroupPolicy ?? configuredFallbackPolicy)
    : (params.groupPolicy ?? missingProviderFallbackPolicy);
  const providerMissingFallbackApplied =
    !params.providerConfigPresent && params.groupPolicy === undefined;
  return { groupPolicy, providerMissingFallbackApplied };
}

export type ResolveProviderRuntimeGroupPolicyParams = {
  providerConfigPresent: boolean;
  groupPolicy?: GroupPolicy;
  defaultGroupPolicy?: GroupPolicy;
};

export type GroupPolicyDefaultsConfig = {
  channels?: {
    defaults?: {
      groupPolicy?: GroupPolicy;
    };
  };
};

export function resolveDefaultGroupPolicy(cfg: GroupPolicyDefaultsConfig): GroupPolicy | undefined {
  return cfg.channels?.defaults?.groupPolicy;
}

export const GROUP_POLICY_BLOCKED_LABEL = {
  group: "group messages",
  guild: "guild messages",
  room: "room messages",
  channel: "channel messages",
  space: "space messages",
} as const;

/**
 * Standard provider runtime policy:
 * - configured provider fallback: open
 * - missing provider fallback: allowlist (fail-closed)
 */
export function resolveOpenProviderRuntimeGroupPolicy(
  params: ResolveProviderRuntimeGroupPolicyParams,
): RuntimeGroupPolicyResolution {
  return resolveRuntimeGroupPolicy({
    providerConfigPresent: params.providerConfigPresent,
    groupPolicy: params.groupPolicy,
    defaultGroupPolicy: params.defaultGroupPolicy,
    configuredFallbackPolicy: "open",
    missingProviderFallbackPolicy: "allowlist",
  });
}

/**
 * Strict provider runtime policy:
 * - configured provider fallback: allowlist
 * - missing provider fallback: allowlist (fail-closed)
 */
export function resolveAllowlistProviderRuntimeGroupPolicy(
  params: ResolveProviderRuntimeGroupPolicyParams,
): RuntimeGroupPolicyResolution {
  return resolveRuntimeGroupPolicy({
    providerConfigPresent: params.providerConfigPresent,
    groupPolicy: params.groupPolicy,
    defaultGroupPolicy: params.defaultGroupPolicy,
    configuredFallbackPolicy: "allowlist",
    missingProviderFallbackPolicy: "allowlist",
  });
}

const warnedMissingProviderGroupPolicy = new Set<string>();

export function warnMissingProviderGroupPolicyFallbackOnce(params: {
  providerMissingFallbackApplied: boolean;
  providerKey: string;
  accountId?: string;
  blockedLabel?: string;
  log: (message: string) => void;
}): boolean {
  if (!params.providerMissingFallbackApplied) {
    return false;
  }
  const key = `${params.providerKey}:${params.accountId ?? "*"}`;
  if (warnedMissingProviderGroupPolicy.has(key)) {
    return false;
  }
  warnedMissingProviderGroupPolicy.add(key);
  const blockedLabel = params.blockedLabel?.trim() || "group messages";
  params.log(
    `${params.providerKey}: channels.${params.providerKey} is missing; defaulting groupPolicy to "allowlist" (${blockedLabel} blocked until explicitly configured).`,
  );
  return true;
}

/**
 * Test helper. Keeps warning-cache state deterministic across test files.
 */
export function resetMissingProviderGroupPolicyFallbackWarningsForTesting(): void {
  warnedMissingProviderGroupPolicy.clear();
}

/**
 * Channels carry two separate group controls that are easy to confuse:
 * `groupAllowFrom` filters SENDERS, while the `groups` map is keyed by GROUP.
 * Putting a group identifier in the sender list is silently fatal -- the entry
 * can never match a sender, so under `groupPolicy: "allowlist"` every group
 * message is blocked with no visible log line. Detect that mistake so callers
 * can say so out loud.
 */
export function findGroupLikeAllowFromEntries(params: {
  groupAllowFrom?: Array<string | number> | null;
  /** Configured group identifiers, e.g. the keys of `channels.<provider>.groups`. */
  groupIds?: Iterable<string> | null;
  /** Channel-specific shape test, e.g. a WhatsApp JID ending in `@g.us`. */
  looksLikeGroupId?: (entry: string) => boolean;
}): string[] {
  const entries = params.groupAllowFrom ?? [];
  if (entries.length === 0) {
    return [];
  }
  const configuredGroupIds = new Set<string>();
  for (const id of params.groupIds ?? []) {
    const trimmed = String(id).trim();
    // "*" is a legitimate wildcard in the groups map, never a misplaced entry.
    if (trimmed && trimmed !== "*") {
      configuredGroupIds.add(trimmed.toLowerCase());
    }
  }
  const offenders = new Set<string>();
  for (const raw of entries) {
    const entry = String(raw).trim();
    if (!entry || entry === "*") {
      continue;
    }
    if (configuredGroupIds.has(entry.toLowerCase()) || params.looksLikeGroupId?.(entry)) {
      offenders.add(entry);
    }
  }
  return [...offenders];
}

const warnedGroupLikeAllowFromEntries = new Set<string>();

/**
 * Emit the misconfiguration above once per provider/account. Log at a level the
 * operator actually sees: the whole failure mode is that it is invisible.
 */
export function warnGroupLikeAllowFromEntriesOnce(params: {
  providerKey: string;
  accountId?: string;
  entries: string[];
  senderListKey?: string;
  groupMapKey?: string;
  log: (message: string) => void;
}): boolean {
  if (params.entries.length === 0) {
    return false;
  }
  const key = `${params.providerKey}:${params.accountId ?? "*"}`;
  if (warnedGroupLikeAllowFromEntries.has(key)) {
    return false;
  }
  warnedGroupLikeAllowFromEntries.add(key);
  const senderListKey = params.senderListKey ?? "groupAllowFrom";
  const groupMapKey = params.groupMapKey ?? "groups";
  const base = `channels.${params.providerKey}.${senderListKey}`;
  params.log(
    `${base} contains group identifier(s): ${params.entries.join(", ")}. ${senderListKey} filters SENDERS, so these entries can never match and are ignored; under groupPolicy "allowlist" this blocks every group message. Put group identifiers in channels.${params.providerKey}.${groupMapKey} instead.`,
  );
  return true;
}

/**
 * Test helper. Keeps warning-cache state deterministic across test files.
 */
export function resetGroupLikeAllowFromEntryWarningsForTesting(): void {
  warnedGroupLikeAllowFromEntries.clear();
}
