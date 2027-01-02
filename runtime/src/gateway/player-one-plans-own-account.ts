import { profileIdsOfProvider } from "../agents/auth-profiles/routability.js";
import { loadAuthProfileStore } from "../agents/auth-profiles/store.js";
import { noteTrialGoesOn } from "../agents/providers/player-one-plan-news.js";
import {
  type OwnAccountPlanRemoval,
  removePlayerOnePlansForOwnAccount,
} from "../agents/providers/player-one-plans-own-account.js";
import { isRoutableOwnChatAccount, readSwitchedOffProviderIds } from "../agents/providers/player-one-plans-own-chat.js";
import { PLAYER_ONE_AI_DISPLAY_NAME, PLAYER_ONE_PLANS_REMOVED_TEXT } from "../canon/player-one-plans.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("agents/player-one-plans");

export type OwnAccountHookDeps = {
  remove: (profileId: string) => Promise<OwnAccountPlanRemoval>;
  append: typeof appendBootSystemEntry;
  resolveSessionKey: () => string;
  noteTrialGoesOn: (profileId: string) => Promise<void>;
};

const liveDeps: OwnAccountHookDeps = {
  remove: (profileId) => removePlayerOnePlansForOwnAccount(profileId),
  append: appendBootSystemEntry,
  resolveSessionKey: resolveMainSessionKeyFromConfig,
  noteTrialGoesOn: (profileId) => noteTrialGoesOn(profileId),
};

/**
 * The one hook after an account may have become usable for chat (A-1201-11, plan section 6): an own AI that becomes
 * routable for chat removes Player One AI (`agents/providers/player-one-plans-own-account.ts`), and the operator reads
 * one line about it on the main session, a `connection-status` entry as every other account change.
 *
 * Called where an account is added and where a held chat use is switched on, once the write is done:
 * - adding: `providers.connect` (API keys, routers, custom endpoints, an agent's connect and the env-key migration,
 *   which connects through it), the OAuth callback (`onboard.oauth.callback`) and the device-code sign-in
 *   (`onboard-device-sign-in.ts`);
 * - switching on: `providers.setAccountPlace`, the last step's `providers.confirmPlaces`, the `providers` tool's
 *   use_for once the operator allows it (`switchOnAccountUses`) and an agent's `providers.redeemPlaceGrant`, and the
 *   operator switching an account (`providers.clearAccountDisabled`) or a provider (`providers.setEnabled`) back on.
 *
 * Only a NEW or NEWLY routable account counts: the caller says whether it was an own chat account routable for chat
 * before its write (`wasRoutableForChat`, read with `isRoutableOwnChatAccountNow`), and one that was does nothing. So
 * re-entering a key or signing in again does not remove a plan the operator brought back with "Use this plan".
 *
 * Never blocks or fails the caller: it returns at once, the work runs in the background, and a failure is logged.
 */
export function afterChatUseMayHaveStarted(
  params: { profileId: string; wasRoutableForChat: boolean },
  deps: OwnAccountHookDeps = liveDeps,
): void {
  if (params.wasRoutableForChat) {
    return;
  }
  // An async function: whatever the work throws, store or Vault, reaches the catch, never the caller.
  void removePlansAfterChatUse(params.profileId, deps).catch((err: unknown) => {
    log.warn(`evt=plan_own_account_failed profile=${params.profileId} error=${errorText(err)}`);
  });
  // Takes its turn on the plan lane now, right behind the removal's and ahead of the page's question, which comes once
  // the connect is answered: a question never finds the account connected and no word on the trial.
  void deps.noteTrialGoesOn(params.profileId).catch((err: unknown) => {
    log.warn(`evt=own_account_note_failed profile=${params.profileId} error=${errorText(err)}`);
  });
}

/**
 * Whether `profileId` is, right now, an own chat account routable for chat: what a caller reads before its write and
 * hands to `afterChatUseMayHaveStarted`. A store that cannot be read counts as not routable (the hook then decides).
 */
export function isRoutableOwnChatAccountNow(profileId: string): boolean {
  try {
    return isRoutableOwnChatAccount(loadAuthProfileStore({ mode: "canonical-no-external-sync" }), profileId, {
      switchedOffProviders: readSwitchedOffProviderIds(),
      now: Date.now(),
    });
  } catch {
    return false;
  }
}

/**
 * The accounts of `provider` with whether each is, right now, an own chat account routable for chat: what
 * `providers.setEnabled` reads before it switches the provider back on, one hook call per account after.
 */
export function ownChatAccountsOfProvider(provider: string): Array<{ profileId: string; wasRoutableForChat: boolean }> {
  try {
    const store = loadAuthProfileStore({ mode: "canonical-no-external-sync" });
    const context = { switchedOffProviders: readSwitchedOffProviderIds(), now: Date.now() };
    return profileIdsOfProvider(store, provider).map((profileId) => ({
      profileId,
      wasRoutableForChat: isRoutableOwnChatAccount(store, profileId, context),
    }));
  } catch {
    return [];
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "unknown";
}

/** Exported for tests: the hook's work, awaited. */
export async function removePlansAfterChatUse(
  profileId: string,
  overrides: Partial<OwnAccountHookDeps> = liveDeps,
): Promise<OwnAccountPlanRemoval> {
  const deps = { ...liveDeps, ...overrides };
  const removal = await deps.remove(profileId);
  if (removal.status !== "removed") {
    return removal;
  }
  const result = await deps.append({
    sessionKey: deps.resolveSessionKey(),
    type: "connection-status",
    severity: "info",
    text: PLAYER_ONE_PLANS_REMOVED_TEXT,
    idempotencyKey: `player-one-plans-removed:${profileId}:${removal.planIds.join(",")}`,
    data: {
      source: "player-one-plans",
      status: "removed",
      provider: PLAYER_ONE_AI_DISPLAY_NAME,
      profileId,
      planIds: removal.planIds,
    },
  });
  if (!result.ok) {
    log.warn(`evt=plan_own_account_notice_failed profile=${profileId} error=${result.error ?? "unknown"}`);
  }
  return removal;
}
