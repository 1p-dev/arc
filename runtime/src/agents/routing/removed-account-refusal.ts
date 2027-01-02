/**
 * Shared leaf helpers for run-time refusals when an account has a `removed_accounts` record.
 *
 * Leaf module: imports only `canon/provider-account-subject.ts`, `agents/provider-id.ts`,
 * `auth-profiles/paths.ts`, `providers/store.ts`, and `routing/removed-accounts.ts` so routing,
 * sessions, auth-profiles, model-fallback, and harness start code can all read the same refusal
 * wording without pulling in the plugin runtime.
 */

import { splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import {
  parseVirtualAccountProfileId,
  providerAccountSubject,
  providerConsumerLabel,
} from "../../canon/provider-account-subject.js";
import { isAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import { normalizeProviderIdForAuth } from "../provider-id.js";
import { readProviders } from "../providers/store.js";
import { isPendingRouterDrop, type RemovedAccount, removedAccountOf, wasRemovedInArc } from "./removed-accounts.js";

/** Error code on `FailoverError` when a user-pinned account has a `removed_accounts` record. */
export const REMOVED_ACCOUNT_ERROR_CODE = "account_removed";

/** The same, when the account was named by the turn's route and not picked for the chat. */
export const REMOVED_ROUTE_ACCOUNT_ERROR_CODE = "route_account_removed";

/** A turn stopped on a removed account: no other model is tried, and none replaces the chat's choice. */
export function isRemovedAccountErrorCode(code: string | null | undefined): boolean {
  return code === REMOVED_ACCOUNT_ERROR_CODE || code === REMOVED_ROUTE_ACCOUNT_ERROR_CODE;
}

/** True when a session account pin source is a deliberate user pin, never `"auto"`. */
export function isNamedAccountPinSource(source: string | undefined): boolean {
  return source === "user";
}

/**
 * True when `profileId`'s `<provider>:<name>` prefix matches `provider` after auth-provider normalization.
 * Used when `profileId` is missing from the auth store (so `store.profiles[profileId].provider` is gone):
 * a removed pin for provider X must not block a chat that was moved to provider Y.
 */
export function isProfileIdForProvider(profileId: string, provider: string): boolean {
  const colon = profileId.indexOf(":");
  if (colon <= 0) {
    return false;
  }
  return normalizeProviderIdForAuth(profileId.slice(0, colon)) === normalizeProviderIdForAuth(provider);
}

/** Human-facing subject for a removed profile id (never a raw email or profile id suffix). */
export function removedAccountSubject(profileId: string): string {
  return providerAccountSubject({ profileId });
}

/** UTC ISO date (`YYYY-MM-DD`) of a removal timestamp, or a plain fallback when unreadable. */
export function formatRemovedAccountDate(removedAt: number): string {
  if (!Number.isFinite(removedAt)) {
    return "an earlier date";
  }
  const date = new Date(removedAt);
  return Number.isNaN(date.getTime()) ? "an earlier date" : date.toISOString().slice(0, 10);
}

/**
 * Look up the removal record for `profileId`, gated on single-store mode (`isAuthSingleStoreEnabled()`).
 * In per-agent store mode, an account missing from one store may live in another, so it is never read as removed.
 */
export function removedAccountRecordIfSingleStore(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): RemovedAccount | undefined {
  if (!isAuthSingleStoreEnabled()) {
    return undefined;
  }
  return removedAccountOf(profileId, stored);
}

/**
 * Look up the removal record for a pinned account (direct or `:via:` router account), gated on single-store mode.
 * Returns undefined when `profileId` has no `removed_accounts` row.
 */
export function removedDirectAccountRecordIfSingleStore(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): RemovedAccount | undefined {
  return removedAccountRecordIfSingleStore(profileId, stored);
}

/** True when `profileId` is awaiting 10-minute confirmation of a router drop, gated on single-store mode. */
export function isPendingRouterDropIfSingleStore(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): boolean {
  return isAuthSingleStoreEnabled() && isPendingRouterDrop(profileId, stored);
}

export type SessionPinAccountLike = {
  modelOverride?: string;
  authProfileOverride?: string;
  authProfileOverrideSource?: "auto" | "user";
  authProfileOverrideCompactionCount?: number;
};

/** Extract any explicit `@profileId` suffix from a stored model override string. */
export function modelOverrideProfileId(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return undefined;
  }
  const { ref, invalidThinking } = splitTrailingThinkingLevel(trimmed);
  const candidate = invalidThinking === undefined ? ref.trim() : trimmed;
  return splitTrailingAuthProfile(candidate).profile?.trim() || undefined;
}

/**
 * Return the account id explicitly pinned by a person on a session row (`model@<id>` or
 * a deliberate `"user"` `authProfileOverride`, never `"auto"`), or undefined.
 */
export function namedUserAccountPinOf(entry: SessionPinAccountLike | undefined): string | undefined {
  if (!entry) {
    return undefined;
  }
  return modelOverrideProfileId(entry.modelOverride) ?? pickedAccountBesideModelOf(entry);
}

/**
 * The account a person picked for the chat, stored beside its model or with no model at all. One written in the model
 * itself (`model@<id>`) belongs to that model's pick, and one Arc placed (`"auto"`) is no pick.
 */
export function pickedAccountBesideModelOf(entry: SessionPinAccountLike | undefined): string | undefined {
  const account = entry?.authProfileOverride?.trim();
  if (!entry || !account) {
    return undefined;
  }
  const source =
    entry.authProfileOverrideSource ?? (typeof entry.authProfileOverrideCompactionCount === "number" ? "auto" : "user");
  return isNamedAccountPinSource(source) ? account : undefined;
}

/**
 * Return the removed account pinned on a session row — either via `model@<account>`
 * (direct or `:via:` router account) or a deliberate user `authProfileOverride` (never `"auto"`).
 * Independent of the current turn's provider, route, or allowlist.
 */
export function removedDirectSessionPin(
  entry: SessionPinAccountLike | undefined,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): { profileId: string; record: RemovedAccount } | undefined {
  if (!entry) {
    return undefined;
  }
  const fromModel = modelOverrideProfileId(entry.modelOverride);
  if (fromModel) {
    const record = removedDirectAccountRecordIfSingleStore(fromModel, stored);
    if (record) {
      return { profileId: fromModel, record };
    }
  }
  const fromAuth = entry.authProfileOverride?.trim();
  if (fromAuth) {
    const source =
      entry.authProfileOverrideSource ??
      (typeof entry.authProfileOverrideCompactionCount === "number" ? "auto" : "user");
    if (isNamedAccountPinSource(source)) {
      const record = removedDirectAccountRecordIfSingleStore(fromAuth, stored);
      if (record) {
        return { profileId: fromAuth, record };
      }
    }
  }
  return undefined;
}

/** Return the pinned account id on `entry` when it is missing and awaiting 10-minute router-drop confirmation. */
export function pendingRouterDropSessionPin(
  entry: SessionPinAccountLike | undefined,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): string | undefined {
  if (!entry) {
    return undefined;
  }
  const fromModel = modelOverrideProfileId(entry.modelOverride);
  if (fromModel && isPendingRouterDropIfSingleStore(fromModel, stored)) {
    return fromModel;
  }
  const fromAuth = entry.authProfileOverride?.trim();
  const source =
    entry.authProfileOverrideSource ?? (typeof entry.authProfileOverrideCompactionCount === "number" ? "auto" : "user");
  return fromAuth && isNamedAccountPinSource(source) && isPendingRouterDropIfSingleStore(fromAuth, stored)
    ? fromAuth
    : undefined;
}

/**
 * The row as a turn reads it while its router's deletion of the picked account isn't confirmed: a copy without the pick.
 * Any other row is returned as it is. Only for reading: whatever writes the chat's row must be given the row itself.
 */
export function entryWithoutWaitingPick<T extends SessionPinAccountLike & { providerOverride?: string }>(
  entry: T,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): T {
  if (!pendingRouterDropSessionPin(entry, stored)) {
    return entry;
  }
  const copy = { ...entry };
  delete copy.providerOverride;
  delete copy.modelOverride;
  // An account Arc placed the chat on isn't the pick: it stays.
  if (!entry.authProfileOverride || namedUserAccountPinOf({ ...entry, modelOverride: undefined })) {
    delete copy.authProfileOverride;
    delete copy.authProfileOverrideSource;
    delete copy.authProfileOverrideCompactionCount;
  }
  return copy;
}

function isRouterProviderConnected(adapterId: string): boolean {
  const normalized = adapterId.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  try {
    return readProviders().some(
      (row) =>
        row.enabled && (row.id.trim().toLowerCase() === normalized || row.type?.trim().toLowerCase() === normalized),
    );
  } catch {
    return false;
  }
}

function formatRemovedRouterTail(adapterId: string): string {
  if (isRouterProviderConnected(adapterId)) {
    const routerLabel = providerConsumerLabel(adapterId);
    return (
      `${routerLabel} is connected, but Arc doesn't recognize this chat's account on it. ` +
      `Nothing else was tried. Open the model picker to choose another model for this chat.`
    );
  }
  return (
    `Nothing else was tried. Pick another model for this chat in the model picker. ` +
    `Connecting the same router again at the same address, with its management key, brings this account back if the router still has it.`
  );
}

/** Plain refusal for a chat whose pinned account (direct or router `:via:`) was removed. */
export function formatRemovedPinnedAccountRefusal(record: RemovedAccount): string {
  const account = removedAccountSubject(record.profileId);
  const date = formatRemovedAccountDate(record.removedAt);
  const parsedVia = parseVirtualAccountProfileId(record.profileId);
  if (parsedVia) {
    return `This chat is pinned to ${account}, which was removed on ${date}. ${formatRemovedRouterTail(parsedVia.adapter)}`;
  }
  return (
    `This chat is pinned to ${account}, which was removed on ${date}. ` +
    `Nothing else was tried. Pick another account or model for this chat.`
  );
}

/** Plain refusal for a message that waited on an account its route named then, when the route has changed since. */
export function formatRemovedQueuedAccountRefusal(record: RemovedAccount): string {
  return (
    `This message was waiting to run on ${removedAccountSubject(record.profileId)}, ` +
    `which was removed on ${formatRemovedAccountDate(record.removedAt)}. ` +
    `Nothing else was tried. Send it again to use your routing as it is now.`
  );
}

export type RemovedRoutingTarget =
  | { kind: "rule"; ruleId: string }
  | { kind: "pool"; poolName: string }
  | { kind: "session" }
  | { kind: "activation" }
  | { kind: "default" };

/** Plain refusal for a matched rule, pool strategy, chat route, activation, or default chain whose primary names a removed account. */
export function formatRemovedRoutingPrimaryRefusal(params: {
  record: RemovedAccount;
  target?: RemovedRoutingTarget;
  ruleId?: string;
}): string {
  const account = removedAccountSubject(params.record.profileId);
  const date = formatRemovedAccountDate(params.record.removedAt);
  const target: RemovedRoutingTarget =
    params.target ?? (params.ruleId ? { kind: "rule", ruleId: params.ruleId } : { kind: "default" });
  switch (target.kind) {
    case "rule":
      return (
        `Rule "${target.ruleId}" starts with ${account}, which was removed on ${date}. ` +
        `Nothing else was tried. Edit rule ${target.ruleId} in Routing.`
      );
    case "pool":
      return (
        `Pool "${target.poolName}" starts with ${account}, which was removed on ${date}. ` +
        `Nothing else was tried. Edit pool ${target.poolName} in Routing.`
      );
    case "session": {
      const parsedVia = parseVirtualAccountProfileId(params.record.profileId);
      if (parsedVia) {
        return `This chat's route starts with ${account}, which was removed on ${date}. ${formatRemovedRouterTail(parsedVia.adapter)}`;
      }
      return (
        `This chat's route starts with ${account}, which was removed on ${date}. ` +
        `Nothing else was tried. Pick another account or model for this chat.`
      );
    }
    case "activation": {
      const parsedVia = parseVirtualAccountProfileId(params.record.profileId);
      if (parsedVia) {
        return `This chat's active route starts with ${account}, which was removed on ${date}. ${formatRemovedRouterTail(parsedVia.adapter)}`;
      }
      return (
        `This chat's active route starts with ${account}, which was removed on ${date}. ` +
        `Nothing else was tried. Pick another account or model for this chat.`
      );
    }
    case "default":
      return (
        `The default routing chain starts with ${account}, which was removed on ${date}. ` +
        `Nothing else was tried. Edit the default chain in Routing.`
      );
  }
}

/** Plain operator notice when a routing rule, pool strategy, chat route, or default chain skips a removed fallback (non-primary) entry. */
export function formatRemovedRoutingFallbackNotice(params: {
  record: RemovedAccount;
  target?: RemovedRoutingTarget;
  ruleId?: string;
}): string {
  const account = removedAccountSubject(params.record.profileId);
  const target: RemovedRoutingTarget =
    params.target ?? (params.ruleId ? { kind: "rule", ruleId: params.ruleId } : { kind: "default" });
  switch (target.kind) {
    case "rule":
      return `Routing rule "${target.ruleId}" skips a fallback entry on removed ${account}. Edit rule ${target.ruleId} in Routing.`;
    case "pool":
      return `Pool "${target.poolName}" skips a fallback entry on removed ${account}. Edit pool ${target.poolName} in Routing.`;
    case "session":
      return `A chat route skips a fallback entry on removed ${account}. Pick another account or model for that chat.`;
    case "activation":
      return `An active chat route skips a fallback entry on removed ${account}. Pick another account or model for that chat.`;
    case "default":
      return `The default routing chain skips a fallback entry on removed ${account}. Edit the default chain in Routing.`;
  }
}

/** The removal of the account a turn's route names, when it was made in Arc: only the chat's own account may answer. */
export function removedRouteAccountRecord(
  profileId: string,
  stored: ReadonlySet<string> | ((profileId: string) => boolean),
): RemovedAccount | undefined {
  const record = removedAccountRecordIfSingleStore(profileId, stored);
  return wasRemovedInArc(record) ? record : undefined;
}

/** Plain refusal for a turn whose route named an account that is removed by now. */
export function formatRemovedRouteAccountRefusal(record: RemovedAccount): string {
  return (
    `Your routing chose ${removedAccountSubject(record.profileId)} for this turn, ` +
    `and it was removed on ${formatRemovedAccountDate(record.removedAt)}. ` +
    `No other account or model takes its place. Check in Routing that nothing still starts with it, then try again.`
  );
}

/** Plain refusal when a harness agent's chosen model names a removed account. */
export function formatRemovedHarnessModelRefusal(params: {
  agentId: string;
  model: string;
  record: RemovedAccount;
}): string {
  const account = removedAccountSubject(params.record.profileId);
  return `${params.agentId}'s chosen model ${params.model} is on removed ${account}: change it on the agent's page.`;
}

/** Plain refusal when a harness agent's allowed models list contains only entries on removed accounts. */
export function formatRemovedHarnessListRefusal(params: { agentId: string; record: RemovedAccount }): string {
  const account = removedAccountSubject(params.record.profileId);
  return `${params.agentId}'s allowed models list only names removed ${account}: update its models on the agent's page.`;
}

/** Plain refusal when the first routing entry of a harness start names a removed account. */
export function formatRemovedHarnessFirstEntryRefusal(params: {
  agentId: string;
  model: string;
  record: RemovedAccount;
  redactSignInLocations?: boolean;
}): string {
  if (params.redactSignInLocations) {
    return `The first routing entry for ${params.agentId} is on an account that was removed. Ask the operator. Nothing was started.`;
  }
  const account = removedAccountSubject(params.record.profileId);
  const date = formatRemovedAccountDate(params.record.removedAt);
  return (
    `The first routing entry for ${params.agentId} (${params.model}) is on ${account}, which was removed on ${date}. ` +
    `Nothing was started. Change that entry in Routing.`
  );
}
