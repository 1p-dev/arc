/**
 * What the run loop does when a Player One AI plan account's key is refused (A-1201-11, A3; plan sections 3 and 5).
 *
 * The provider's own plugin reads the refusal (`readAccountLimit`, `extensions/player-one-provider/refusal.ts`); this
 * module is the gateway side the plugin cannot reach. It acts only for a plan account (`isPlayerOnePlanAccount`: the
 * provider plus the `plan-` profile marker), so a key pasted by hand, a customer's `cliproxy` router and every other
 * provider keep the run loop's usual handling. What it decides, per refusal:
 *
 * - **used up** (429 with a quota reset): the account rests until the reset (the harness pool's resting mark, so every
 *   route skips it) and the turn ends with the used-up card (`PlayerOnePlanUsedUpError`).
 * - **busy** (429 `Retry-After: 1`, the key's concurrency limit): nothing is shown or recorded; the same account is
 *   tried again after a second, at most `MAX_BUSY_RETRIES` times in one run.
 * - **model refused** (403 `permission_error` / `insufficient_quota`) or **key refused** (401): ONE plan check, through
 *   A1's single-flight runner (`runPlayerOnePlanCheck({ trigger: "provider-refusal" })`, so it folds with a platform
 *   nudge or the card's check already running), then the turn is tried once more when the account is still there.
 *
 * The once-only rule (Frank, 1 Dec 17:41: "one re-check on a refusal"): a refusal starts a streak on its account, and
 * only the first refusal of a streak checks. The streak ends when the account next serves a turn. So a second
 * refusal in a row, in the same run or the next, never checks again: a refused model then ends the turn as "model not
 * allowed" (never "reconnect"), and a refused key goes to the usual handling. The same holds when the check finds the
 * plan gone (its account removed, quietly) or cannot reach the platform: no retry. Nothing here runs on a timer.
 */
import {
  isPlayerOnePlanAccount,
  isPlayerOnePlanProvider,
  PLAYER_ONE_PLAN_MODEL_REFUSED_CODE,
  PLAYER_ONE_TRIAL_PROVIDER_ID,
  playerOnePlanProviderOfProfile,
  type PlayerOnePlanTier,
} from "../../canon/player-one-plans.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readProviderAccountLimitWithPlugin } from "../../plugins/provider-runtime.js";
import { extractLeadingHttpStatus } from "../../shared/assistant-error-format.js";
import { ensureAuthProfileStore } from "../auth-profiles.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { FailoverError } from "../failover-error.js";
import { playerOnePlanBuyUrl, playerOnePlanTier } from "../player-one-plan-resting.js";
import { PlayerOnePlanUsedUpError } from "../player-one-plan-used-up.js";
import { notifyPlayerOnePlanUsage } from "./player-one-plan-usage-notice.js";
import { type PlayerOnePlanCheckResult, runPlayerOnePlanCheck } from "./player-one-plans.js";

/** The provider a plan account belongs to (trial or paid), for the errors a refusal ends in. */
function planProviderOf(profileId: string | undefined): string {
  return (profileId && playerOnePlanProviderOfProfile(profileId)) || PLAYER_ONE_TRIAL_PROVIDER_ID;
}

const log = createSubsystemLogger("agents/player-one-plans");

/** How many times one run tries a busy key again before the usual handling takes the refusal. */
export const MAX_BUSY_RETRIES = 2;
/** How long a busy retry waits: the provider's concurrency refusal says one second. */
export const BUSY_RETRY_DELAY_MS = 1_000;

export type PlayerOnePlanRefusal =
  | { kind: "used-up"; until: number }
  | { kind: "busy" }
  | { kind: "recheck"; cause: "model-refused" | "key-refused" };

/**
 * The plan account's refusal as the provider reads it, from the error text the run loop holds (`<status>: <body>`,
 * `<status> <body>`, or `<Vendor> error (<status>): <body>`, as pi-ai writes it). Undefined for any account that is not
 * a plan account, and for any refusal the provider does not read.
 */
export function readPlayerOnePlanRefusal(params: {
  provider: string;
  profileId: string | undefined;
  errorText: string | undefined;
  cfg?: PlayerOneConfig;
  now: number;
  read?: typeof readProviderAccountLimitWithPlugin;
}): PlayerOnePlanRefusal | undefined {
  if (!isPlayerOnePlanProvider(params.provider) || !isPlayerOnePlanAccount(params.profileId)) {
    return undefined;
  }
  const status = params.errorText ? extractLeadingHttpStatus(params.errorText.trim()) : null;
  if (!status) {
    return undefined;
  }
  let limit: ReturnType<typeof readProviderAccountLimitWithPlugin>;
  try {
    limit = (params.read ?? readProviderAccountLimitWithPlugin)({
      provider: params.provider,
      config: params.cfg,
      context: {
        provider: params.provider,
        status: status.code,
        headers: new Headers(),
        body: status.rest,
        now: params.now,
      },
    });
  } catch (err) {
    log.warn(`evt=plan_refusal_reader_failed error=${err instanceof Error ? err.name : "unknown"}`);
    return undefined;
  }
  switch (limit?.kind) {
    case "account":
      return { kind: "used-up", until: limit.until };
    case "throttle":
      return { kind: "busy" };
    case "recheck":
      return { kind: "recheck", cause: limit.cause };
    default:
      return undefined;
  }
}

/** The accounts whose refusal streak already had its one plan check, until each next serves a turn. */
const streaks = new Map<string, "model-refused" | "key-refused">();

/** A plan account served a turn: its next refusal may check the plan again. */
export function notePlayerOnePlanAccountServed(profileId: string | undefined): void {
  if (profileId) {
    streaks.delete(profileId);
  }
}

/**
 * The run loop's call after any attempt that served: for a plan account, its refusal streak ends and the chat may be
 * told the plan is running low (`player-one-plan-usage-notice.ts`). Every other account: nothing.
 */
export function notePlayerOnePlanTurnServed(
  params: { profileId: string | undefined; sessionKey: string | undefined },
  notify: typeof notifyPlayerOnePlanUsage = notifyPlayerOnePlanUsage,
): void {
  if (!isPlayerOnePlanAccount(params.profileId) || !params.profileId) {
    return;
  }
  notePlayerOnePlanAccountServed(params.profileId);
  if (params.sessionKey) {
    notify({ sessionKey: params.sessionKey, profileId: params.profileId });
  }
}

/**
 * After the check, take the plan account as the check wrote it into the run's store (a rotated key may sit in a new
 * Vault item). False when the account is gone: the check removed it, and there is nothing to retry on.
 */
export function reloadPlayerOnePlanAccount(
  store: AuthProfileStore,
  agentDir: string | undefined,
  profileId: string,
  load: typeof ensureAuthProfileStore = ensureAuthProfileStore,
): boolean {
  const written = load(agentDir, { allowKeychainPrompt: false }).profiles[profileId];
  if (!written) {
    return false;
  }
  store.profiles[profileId] = written;
  return true;
}

export const playerOnePlanRefusalTesting = {
  reset(): void {
    streaks.clear();
  },
};

/** What the run loop does next with a plan account's refusal. */
export type PlayerOnePlanRefusalStep =
  /** Wait `delayMs`, then send the same attempt again on the same account. */
  | { action: "retry"; delayMs: number }
  /** The plan check ran and the account is still there: reload its key and send the attempt again. */
  | { action: "retry-after-check" }
  /** End the attempt with this failover (the used-up card, or "model not allowed"). Nothing is benched. */
  | { action: "fail"; error: FailoverError }
  /** Leave the refusal to the run loop's usual handling. */
  | { action: "usual" };

export type PlayerOnePlanRefusalDeps = {
  runCheck: (input: { trigger: "provider-refusal" }) => Promise<PlayerOnePlanCheckResult>;
  /** Rest the account until `until` (the harness pool's resting mark). Never throws. */
  rest: (profileId: string, until: number) => Promise<void>;
  /** The plan's buy page from the last check's marker, when it has one. */
  buyUrl: (profileId: string) => string | undefined;
  /** The plan's tier (`"free-trial"` or `"paid"`) from the last check's marker, when known. */
  tier?: (profileId: string) => PlayerOnePlanTier | undefined;
};

/**
 * One run's handler of plan-account refusals: it counts that run's busy retries; the check streak is the account's
 * own and outlives the run (see the module comment).
 */
export function createPlayerOnePlanRefusalHandler(deps: PlayerOnePlanRefusalDeps) {
  let busyRetries = 0;
  return {
    async onRefusal(params: {
      refusal: PlayerOnePlanRefusal;
      profileId: string;
      model: string;
      now: number;
    }): Promise<PlayerOnePlanRefusalStep> {
      const { refusal, profileId, model, now } = params;
      if (refusal.kind === "busy") {
        if (busyRetries >= MAX_BUSY_RETRIES) {
          return { action: "usual" };
        }
        busyRetries += 1;
        return { action: "retry", delayMs: BUSY_RETRY_DELAY_MS };
      }
      if (refusal.kind === "used-up") {
        await deps.rest(profileId, refusal.until);
        log.info(`evt=plan_used_up profile=${profileId} until=${new Date(refusal.until).toISOString()}`);
        return {
          action: "fail",
          error: new PlayerOnePlanUsedUpError({
            model,
            profileId,
            until: refusal.until,
            now,
            buyUrl: deps.buyUrl(profileId),
            tier: deps.tier?.(profileId),
          }),
        };
      }
      if (streaks.has(profileId)) {
        // A second refusal in a row: the plan was checked for this streak already, so it is not checked again.
        log.info(`evt=plan_refusal_again profile=${profileId} cause=${refusal.cause}`);
        return refusal.cause === "model-refused"
          ? { action: "fail", error: modelRefused(model, profileId) }
          : { action: "usual" };
      }
      streaks.set(profileId, refusal.cause);
      const result = await deps.runCheck({ trigger: "provider-refusal" });
      const stillThere =
        result.status === "ok" &&
        result.plans.some((plan) => plan.profileId === profileId && plan.account === "connected");
      log.info(
        `evt=plan_refusal_checked profile=${profileId} cause=${refusal.cause} outcome=${result.status} retry=${stillThere}`,
      );
      if (stillThere) {
        return { action: "retry-after-check" };
      }
      // The plan is gone (the check removed its account, quietly) or the platform could not say: no retry. A
      // refused model still ends as "model not allowed", never as a key to reconnect. An authoritative check
      // (`ok` or `none`) that found a 401'd plan gone ends cleanly without benching the deleted profile or
      // asking to reconnect; an unreachable check falls through to the usual handling.
      if (refusal.cause === "model-refused") {
        return { action: "fail", error: modelRefused(model, profileId) };
      }
      if (result.status === "ok" || result.status === "none") {
        return {
          action: "fail",
          error: new FailoverError("Your Player One AI plan is no longer active.", {
            reason: "model_unavailable_on_account",
            provider: planProviderOf(profileId),
            model,
            profileId,
            status: 401,
          }),
        };
      }
      return { action: "usual" };
    },
  };
}

/** "Model not allowed": the plan's key does not serve this model. Not an auth fault, so never "reconnect". */
function modelRefused(model: string, profileId: string): FailoverError {
  // The message names no model: a plan's model is shown only as Player One AI.
  return new FailoverError("Your Player One AI plan does not include this model right now.", {
    reason: "model_unavailable_on_account",
    provider: planProviderOf(profileId),
    model,
    profileId,
    status: 403,
    code: PLAYER_ONE_PLAN_MODEL_REFUSED_CODE,
  });
}

/** The production wiring of the handler's deps, for one run. */
export function playerOnePlanRefusalDeps(rest: PlayerOnePlanRefusalDeps["rest"]): PlayerOnePlanRefusalDeps {
  return {
    runCheck: (input) => runPlayerOnePlanCheck(input),
    rest,
    buyUrl: playerOnePlanBuyUrl,
    tier: playerOnePlanTier,
  };
}
