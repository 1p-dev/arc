/**
 * Taking an account no person named off a chat (`agent-named-account.ts`), once only a person's pick may use it. Apart
 * from the reads there, since for an account a move to the default brought it asks the chat's own account order.
 */

import type { AvailabilityContext } from "../../canon/availability-verdict.js";
import { isOperatorDisableActive } from "../../canon/availability.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { noteFastModeAccountGone } from "../../config/sessions/fast-mode-account.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { splitTrailingAuthProfile } from "../model-ref-profile.js";
import {
  accountBesideAgentsModel,
  accountInMovedModel,
  accountNeedsPersonsPick,
  agentNamedAccountOfRow,
} from "./agent-named-account.js";
import { resolveAuthProfileOrder } from "./order.js";
import type { AuthProfileStore } from "./types.js";
import { isProfileInCooldown, resolveProfilesUnavailableReason } from "./usage.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

/** The turn the chat's account order is read for. */
export type AccountTurn = {
  cfg?: PlayerOneConfig;
  /** The model the turn runs, without its account. Absent: any the account's provider has. */
  modelId?: string;
  /** The chat's pool. Absent: the Default Pool, or every account on an install with none. */
  poolId?: string;
  turnContext?: AvailabilityContext;
  now?: number;
};

/**
 * Whether the chat gives up this account its row holds and no person named (`agentNamedAccountOfRow`), now that only a
 * person's pick may use it. One an agent, Auto or a rule put there always goes. One that came with a move Arc made to
 * the default goes when another account can take its place.
 */
export function chatGivesUpAccount(
  entry: Pick<SessionEntry, "modelInitiatedBy">,
  store: AuthProfileStore,
  profileId: string,
  turn: AccountTurn,
): boolean {
  return (
    accountNeedsPersonsPick(store, profileId) &&
    (entry.modelInitiatedBy !== undefined || anotherCanAnswer(store, profileId, turn))
  );
}

/**
 * Whether the chat's own order, in its pool, has another account that is on for Chat. One that only rests at a limit
 * counts, as it comes back by itself. One that is switched off, or whose sign-in or key was refused, doesn't, nor does a
 * router's account that needs a sign-in there.
 */
function anotherCanAnswer(store: AuthProfileStore, profileId: string, turn: AccountTurn): boolean {
  const provider = store.profiles[profileId]?.provider;
  if (!provider) {
    return false;
  }
  const now = turn.now ?? Date.now();
  return resolveAuthProfileOrder({
    cfg: turn.cfg,
    store,
    provider,
    ...(turn.modelId ? { modelId: turn.modelId } : {}),
    ...(turn.poolId ? { poolId: turn.poolId } : {}),
    ...(turn.turnContext ? { turnContext: turn.turnContext } : {}),
    routableFor: "chat",
    use: "automatic",
    now,
  }).some((id) => id !== profileId && canComeToAnswer(store, id, now));
}

const NEEDS_A_PERSON: ReadonlySet<string> = new Set([
  "auth",
  "auth_permanent",
  "session_expired",
  "suspended",
  "billing",
]);

/** Usable now, or resting in a way that passes without anybody doing something. */
function canComeToAnswer(store: AuthProfileStore, profileId: string, now: number): boolean {
  const credential = store.profiles[profileId]; // secret-scan-ok -- typed runtime value
  if (credential && isVirtualAccountCredential(credential) && credential.display?.status === "sign_in_failed") {
    return false;
  }
  if (!isProfileInCooldown(store, profileId, now)) {
    return true;
  }
  return (
    !isOperatorDisableActive(store.operatorDisabled?.[profileId], now) &&
    !NEEDS_A_PERSON.has(resolveProfilesUnavailableReason({ store, profileIds: [profileId], now }) ?? "")
  );
}

/**
 * Takes an account no person named off a chat's row when the chat gives it up (`chatGivesUpAccount`): its next turn is
 * then placed on another, as any chat without one, on the same model. An account a person named stays.
 */
export function dropAgentNamedAccount(
  entry: SessionEntry,
  store: AuthProfileStore | null | undefined,
  turn: AccountTurn,
): boolean {
  if (!store) {
    return false;
  }
  const { model } = splitTrailingAuthProfile(entry.modelOverride ?? "");
  const provider = entry.providerOverride?.trim();
  const bare =
    // path-comparison-allow: a model id's provider prefix (`openai/gpt-…`), not a filesystem path; nothing is resolved
    provider && model.toLowerCase().startsWith(`${provider.toLowerCase()}/`) ? model.slice(provider.length + 1) : model;
  const asked: AccountTurn = { ...turn, ...((turn.modelId ?? bare) ? { modelId: turn.modelId ?? bare } : {}) };
  const beside = accountBesideAgentsModel(entry);
  const dropsBeside = beside !== undefined && chatGivesUpAccount(entry, store, beside, asked);
  const written = accountInMovedModel(entry);
  const dropsWritten = written !== undefined && chatGivesUpAccount(entry, store, written, asked);
  const now = turn.now ?? Date.now();
  if (dropsBeside) {
    noteFastModeAccountGone(entry, beside, now);
    delete entry.authProfileOverride;
    delete entry.authProfileOverrideSource;
    delete entry.authProfileOverrideCompactionCount;
  }
  if (dropsWritten) {
    if (!dropsBeside && !entry.authProfileOverride?.trim()) {
      noteFastModeAccountGone(entry, written, now);
    }
    entry.modelOverride = model;
    delete entry.modelAccountByArc;
  }
  return dropsBeside || dropsWritten;
}

/** The row as a turn that may not write it reads it: a copy with such an account taken off, else the row itself. */
export function withoutAgentNamedAccount(
  entry: SessionEntry,
  readStore: () => AuthProfileStore,
  turn: AccountTurn,
): SessionEntry {
  if (!agentNamedAccountOfRow(entry)) {
    return entry;
  }
  const copy = { ...entry };
  return dropAgentNamedAccount(copy, readStore(), turn) ? copy : entry;
}
