import {
  type OwnAccountPlanRemoval,
  removePlayerOnePlansForOwnAccount,
} from "../agents/providers/player-one-plans-own-account.js";
import { PLAYER_ONE_AI_DISPLAY_NAME, PLAYER_ONE_PLANS_REMOVED_TEXT } from "../canon/player-one-plans.js";
import { resolveMainSessionKeyFromConfig } from "../config/sessions.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { appendBootSystemEntry } from "./system-entry.js";

const log = createSubsystemLogger("agents/player-one-plans");

export type OwnAccountHookDeps = {
  remove: (profileId: string) => Promise<OwnAccountPlanRemoval>;
  append: typeof appendBootSystemEntry;
  resolveSessionKey: () => string;
};

const liveDeps: OwnAccountHookDeps = {
  remove: (profileId) => removePlayerOnePlansForOwnAccount(profileId),
  append: appendBootSystemEntry,
  resolveSessionKey: resolveMainSessionKeyFromConfig,
};

/**
 * The one hook after a connect wrote an account (A-1201-11, plan section 6): connecting an own AI removes Player One
 * AI (`agents/providers/player-one-plans-own-account.ts`), and the operator reads one line about it on the main
 * session, a `connection-status` entry as every other account change.
 *
 * Every path that adds an account in the gateway ends in one of three places, and each calls this once it has
 * written the account: `providers.connect` (API keys, routers, custom endpoints, an agent's connect and the env-key
 * migration, which connects through it), the OAuth callback (`onboard.oauth.callback`) and the device-code sign-in
 * (`onboard-device-sign-in.ts`).
 *
 * Only a NEW account counts (`created`): reconnecting or refreshing an account already there is not connecting an own
 * AI, so a plan the operator brought back with "Use this plan" stays when they re-enter a key they already had.
 *
 * Never blocks or fails the connect: it returns at once, the work runs in the background, and a failure is logged.
 */
export function afterAccountConnected(
  params: { profileId: string; created: boolean },
  deps: OwnAccountHookDeps = liveDeps,
): void {
  if (!params.created) {
    return;
  }
  // An async function: whatever the work throws, store or Vault, reaches the catch, never the connect.
  void removePlansAfterConnect(params.profileId, deps).catch((err: unknown) => {
    log.warn(`evt=plan_own_account_failed profile=${params.profileId} error=${errorText(err)}`);
  });
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "unknown";
}

/** Exported for tests: the hook's work, awaited. */
export async function removePlansAfterConnect(
  profileId: string,
  deps: OwnAccountHookDeps,
): Promise<OwnAccountPlanRemoval> {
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
