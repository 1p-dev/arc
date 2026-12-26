/**
 * Why each account of a provider cannot serve right now, in one sentence set, for the message a person reads when
 * none of them can (T-1206).
 *
 * The message used to be built from the usage-limited accounts alone. On 6 Dec 2026 a router refused Arc's own key
 * (401) for two accounts while two others were on a usage limit, and the chat said "All 2 Claude accounts (…) hit
 * their usage limit": the two accounts that needed a fix went unnamed, and the operator was told to wait for a reset
 * that would not fix anything. Every account in the walk is now named once, under the state that holds it:
 *
 * - its router refused Arc's key (a fault to fix, named first, with the status the router gave)
 * - usage-limited, until when (`listActiveUsageCooldowns`, as before)
 * - its sign-in needs reconnecting (`listReconnectNeededAccounts`, as before)
 * - its router could not be reached, until when Arc tries it again
 * - cooling down after failed requests, until when
 *
 * Wording only: nothing here decides routing, and every state is read, never written.
 */

import { formatApproxDuration } from "../../canon/duration.js";
import { getVirtualAccountAdapter } from "../providers/virtual-account-adapter.js";
import { type TurnContextInput, currentTurnUseScope, effectiveTurnUseContext } from "../turn-use-scope.js";
import { readStoredAccounts } from "./accounts.js";
import { getActiveModelCooldown } from "./model-cooldowns.js";
import type { AuthProfileStore } from "./types.js";
import {
  formatUsageCooldownMessage,
  listActiveUsageCooldowns,
  listReconnectNeededAccounts,
  usageAccountLabel,
} from "./usage.js";
import { isVirtualAccountCredential } from "./virtual-account-fields.js";

type RouterHeldAccount = {
  accountLabel: string;
  routerLabel: string;
  until: number;
  /** Set when the router refused Arc's own key; `status` is what it answered, when known. */
  keyRejected?: { status?: number };
};

type CoolingAccount = { accountLabel: string; until: number };
type ModelCoolingAccount = { accountLabel: string; until: number; reason?: string };

export type UnavailableAccounts = {
  /** The sentences, or null when no account holds a state worth naming (callers keep their generic copy). */
  message: string | null;
  /** The routers that refused Arc's key, by their label: the failure card names them in its title line. */
  keyRejectedRouters: string[];
};

function utcClock(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

function utcClockWithDate(at: number, now: number): string {
  const iso = new Date(at).toISOString();
  const clock = `${iso.slice(11, 16)} UTC`;
  return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? clock : `${iso.slice(0, 10)} ${clock}`;
}

function isActive(until: number | undefined, now: number): until is number {
  return typeof until === "number" && Number.isFinite(until) && until > now;
}

function routerHoldOf(
  store: AuthProfileStore,
  profileId: string,
  now: number,
  plainRouter: boolean,
): Omit<RouterHeldAccount, "accountLabel"> | undefined {
  const cred = store.profiles?.[profileId];
  if (!cred || !isVirtualAccountCredential(cred)) {
    return undefined;
  }
  const health = getVirtualAccountAdapter(cred.via.adapter)?.connectionHealth(cred.via.connectionProfileId, now);
  if (!health || health.healthy || health.reason !== "connection_unreachable" || !isActive(health.until, now)) {
    return undefined;
  }
  return {
    // A reader shown stand-ins gets the router's kind, never the name the operator gave it.
    routerLabel: plainRouter ? cred.via.adapter : cred.via.label.trim() || cred.via.adapter,
    until: health.until,
    ...(health.clientKeyRejected ? { keyRejected: health.clientKeyRejected } : {}),
  };
}

function groupByRouter(rows: RouterHeldAccount[]): Map<string, RouterHeldAccount[]> {
  const groups = new Map<string, RouterHeldAccount[]>();
  for (const row of rows) {
    groups.set(row.routerLabel, [...(groups.get(row.routerLabel) ?? []), row]);
  }
  return groups;
}

function accountsPhrase(providerLabel: string, rows: ReadonlyArray<{ accountLabel: string }>): string {
  const labels = rows.map((row) => row.accountLabel).join(", ");
  return rows.length === 1
    ? `your ${providerLabel} account (${labels})`
    : `${rows.length} ${providerLabel} accounts (${labels})`;
}

function keyRejectedSentence(providerLabel: string, router: string, rows: RouterHeldAccount[]): string {
  const status = rows.map((row) => row.keyRejected?.status).find((value) => typeof value === "number");
  const verb = rows.length === 1 ? "fails" : "fail";
  return (
    `${router} rejected Arc's key${status !== undefined ? ` (${status})` : ""}, so ` +
    `${accountsPhrase(providerLabel, rows)} ${verb} auth through it until the key is fixed under Admin → Accounts & Pools; ` +
    `waiting will not help.`
  );
}

function unreachableSentence(providerLabel: string, router: string, rows: RouterHeldAccount[]): string {
  const soonest = Math.min(...rows.map((row) => row.until));
  return `${router} could not be reached for ${accountsPhrase(providerLabel, rows)}; Arc tries again after ${utcClock(soonest)}.`;
}

function coolingSentence(providerLabel: string, rows: CoolingAccount[]): string | null {
  if (rows.length === 0) {
    return null;
  }
  const soonest = Math.min(...rows.map((row) => row.until));
  const phrase = accountsPhrase(providerLabel, rows);
  const subject = phrase.charAt(0).toUpperCase() + phrase.slice(1);
  return rows.length === 1
    ? `${subject} is cooling down after failed requests until ${utcClock(soonest)}.`
    : `${subject} are cooling down after failed requests; the first until ${utcClock(soonest)}.`;
}

function modelCoolingSentence(
  providerLabel: string,
  modelId: string | undefined,
  rows: ModelCoolingAccount[],
  now: number,
): string | null {
  if (rows.length === 0) {
    return null;
  }
  const model = modelId?.trim() || "this model";
  const soonest = Math.min(...rows.map((row) => row.until));
  const phrase = accountsPhrase(providerLabel, rows);
  const resetPhrase = `in ${formatApproxDuration(soonest - now)} (${utcClockWithDate(soonest, now)})`;
  if (rows.length === 1) {
    const reason = rows[0].reason?.toLowerCase();
    const state =
      reason === "usage_limit_reached" || reason === "model_cooldown" ? "hit its usage limit" : "is cooling down";
    return `${model} on ${phrase} ${state}; usable again ${resetPhrase}.`;
  }
  return `${model} on ${phrase} is cooling down; the first is usable again ${resetPhrase}.`;
}

/**
 * Name every one of these accounts under the state that keeps it from serving (see the header). An account is named
 * once: a usage limit or a reconnect outranks a router hold, which is shared by every account behind that router, and
 * a router hold outranks a short cooldown.
 */
export function describeUnavailableAccounts(params: {
  store: AuthProfileStore;
  profileIds: string[];
  /** Display label for the provider, e.g. "Claude" (pass providerDisplayName). */
  providerLabel: string;
  /** The model asked for, so a per-model cooldown counts as cooling. */
  modelId?: string;
  now?: number;
  /**
   * The turn the sentences answer (T-1207 Done Gate), joined with the run's scope: they name the operator's accounts
   * (labels, emails), routers and Admin → Accounts, so an outsider's turn (or an unknown one) gets none of them and the
   * caller keeps its generic copy.
   */
  turn?: TurnContextInput;
  /**
   * The account as a sandboxed reader may see it (`tools/sandboxed-profile-ids.ts` `sandboxedAccountRef`): every
   * account is named by it, and a router by its kind, never by an owner's name, email or the router's own label.
   */
  standIn?: (profileId: string) => string;
}): UnavailableAccounts {
  // Every production caller names its turn (the fallback walk, the run); a bare call with no run around it (a test, a
  // status read) keeps the operator's words rather than being judged an unknown turn.
  const judged = params.turn !== undefined || currentTurnUseScope() !== undefined;
  if (judged && effectiveTurnUseContext(params.turn).outside) {
    return { message: null, keyRejectedRouters: [] };
  }
  const { store, profileIds, providerLabel } = params;
  const now = params.now ?? Date.now();
  const standIn = params.standIn;
  const labelOf = (profileId: string, accounts: ReturnType<typeof readStoredAccounts>) =>
    standIn ? standIn(profileId) : usageAccountLabel(store, profileId, accounts);
  const cooldowns = listActiveUsageCooldowns(store, profileIds, now).map((row) =>
    standIn ? { ...row, accountLabel: standIn(row.profileId) } : row,
  );
  const reconnectNeeded = listReconnectNeededAccounts(store, profileIds).map((row) =>
    standIn ? { ...row, accountLabel: standIn(row.profileId) } : row,
  );
  const named = new Set([...cooldowns, ...reconnectNeeded].map((row) => row.profileId));
  const accounts = readStoredAccounts(store);
  const keyRejected: RouterHeldAccount[] = [];
  const unreachable: RouterHeldAccount[] = [];
  const modelCooling: ModelCoolingAccount[] = [];
  const cooling: CoolingAccount[] = [];
  for (const profileId of profileIds) {
    if (named.has(profileId)) {
      continue;
    }
    named.add(profileId);
    const hold = routerHoldOf(store, profileId, now, standIn !== undefined);
    if (hold) {
      const row = { ...hold, accountLabel: labelOf(profileId, accounts) };
      (hold.keyRejected ? keyRejected : unreachable).push(row);
      continue;
    }
    const stats = store.usageStats?.[profileId];
    const accountCooldownUntil = isActive(stats?.cooldownUntil, now) ? stats.cooldownUntil : undefined;
    const modelCooldown = params.modelId ? getActiveModelCooldown(store, profileId, params.modelId, now) : undefined;
    const modelUntil = isActive(modelCooldown?.until, now) ? modelCooldown.until : undefined;
    if (accountCooldownUntil !== undefined) {
      const until = modelUntil !== undefined ? Math.max(accountCooldownUntil, modelUntil) : accountCooldownUntil;
      cooling.push({ accountLabel: labelOf(profileId, accounts), until });
    } else if (modelUntil !== undefined) {
      modelCooling.push({
        accountLabel: labelOf(profileId, accounts),
        until: modelUntil,
        reason: modelCooldown?.reason,
      });
    }
  }
  const keyRejectedGroups = groupByRouter(keyRejected);
  const leading = [...keyRejectedGroups].map(([router, rows]) => keyRejectedSentence(providerLabel, router, rows));
  const trailing = [
    ...[...groupByRouter(unreachable)].map(([router, rows]) => unreachableSentence(providerLabel, router, rows)),
    modelCoolingSentence(providerLabel, params.modelId, modelCooling, now),
    coolingSentence(providerLabel, cooling),
  ].filter((sentence): sentence is string => Boolean(sentence));
  return {
    message: formatUsageCooldownMessage({
      providerLabel,
      cooldowns,
      reconnectNeeded,
      leading: leading.join(" ") || null,
      trailing: trailing.join(" ") || null,
      now,
    }),
    keyRejectedRouters: [...keyRejectedGroups.keys()],
  };
}
