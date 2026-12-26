import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { normalizeModelCooldownKey } from "./model-cooldowns.js";

/**
 * Accounts whose router has just answered that it rests them after a provider overload
 * (`providers/router-upstream-overload.ts`), per account and model, for a minute at most.
 *
 * Not a cooldown: the account is at no limit. So it is held in memory alone, never on the account, and no page or
 * message can show it as one. It only puts the account behind the others a call may already use. With no other, the
 * account is asked as if nothing were noted: the overload may have passed, and a turn that waits a rest out
 * (`pi-embedded-runner/run/router-rest-wait.ts`) starts from that refusal.
 */

/** However long a rest the router states: past it, the account is asked again. */
export const ACCOUNT_REST_MAX_MS = 60_000;

const RESTING = resolveGlobalSingleton(Symbol.for("player-one.restingAccounts"), () => new Map<string, number>());

function restKey(profileId: string, modelId: string): string {
  return `${profileId}\0${normalizeModelCooldownKey(modelId)}`;
}

export function noteAccountResting(params: {
  profileId: string;
  modelId: string | undefined;
  until: number;
  now?: number;
}): void {
  const now = params.now ?? Date.now();
  for (const [key, until] of RESTING) {
    if (until <= now) {
      RESTING.delete(key);
    }
  }
  if (params.modelId?.trim() && params.until > now) {
    RESTING.set(restKey(params.profileId, params.modelId), Math.min(params.until, now + ACCOUNT_REST_MAX_MS));
  }
}

export function isAccountResting(
  profileId: string,
  modelId: string | undefined,
  now: number | undefined = Date.now(),
): boolean {
  return modelId?.trim() ? (RESTING.get(restKey(profileId, modelId)) ?? 0) > now : false;
}

/** The accounts that are not resting; all of them when every one is. */
export function awakeOrAll(profileIds: string[], modelId: string | undefined, now?: number): string[] {
  const awake = profileIds.filter((id) => !isAccountResting(id, modelId, now));
  return awake.length > 0 ? awake : profileIds;
}

/** The same accounts in the same order, the resting ones last. */
export function awakeFirst(profileIds: string[], modelId: string | undefined, now?: number): string[] {
  const resting = profileIds.filter((id) => isAccountResting(id, modelId, now));
  return resting.length > 0 ? [...profileIds.filter((id) => !resting.includes(id)), ...resting] : profileIds;
}

export function clearRestingAccountsForTests(): void {
  RESTING.clear();
}
