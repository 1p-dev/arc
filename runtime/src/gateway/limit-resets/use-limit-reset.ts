/**
 * Using one of the limit resets a provider granted an account (`ProviderUsageSnapshot.limitResets`). It can't be undone.
 *
 * Two callers, each with the operator's own yes for this account and this reset: `providers.useLimitReset` (the button
 * on Accounts, after its confirm) and the `providers` tool's use_reset, on the operator's yes on its card. Never a
 * timer, routing or a sync; a test pins the callers.
 */

import { loadAuthProfileStoreForRuntime } from "../../agents/auth-profiles/store.js";
import { clearProfileUsageAndRateLimitCooldowns } from "../../agents/auth-profiles/usage.js";
import { isVirtualAccountCredential } from "../../agents/auth-profiles/virtual-account-fields.js";
import { emitCooldownEvent } from "../../agents/cooldown/events.js";
import { reconcileProviderUsageCooldowns } from "../../agents/cooldown/reconcile.js";
import { isUsageSnapshotBlockedByWindows } from "../../agents/cooldown/strategies/usage-meter.js";
import { loadConfig } from "../../config/config.js";
import { type ProviderAuth, resolveProviderAuths } from "../../infra/provider-usage.auth.js";
import { sendLimitResetCall } from "../../infra/provider-usage.limit-reset-reads.js";
import { getProviderLimitResets } from "../../infra/provider-usage.limit-reset-support.js";
import { currentLimitResets } from "../../infra/provider-usage.limit-resets.js";
import {
  loadProviderUsageSummary,
  peekProviderUsageSnapshots,
  rereadUsageAfterLimitReset,
} from "../../infra/provider-usage.load.js";
import type { ProviderLimitResetOutcome, ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { clearRouterAccountCooldown } from "../router-panel/account-cooldown-clear.js";
import {
  claimLimitResetAttempt,
  LIMIT_RESET_RETRY_MS,
  type LimitResetAttemptRecord,
  type LimitResetClaimRefusal,
  settleLimitResetAttempt,
} from "./attempts.js";

const log = createSubsystemLogger("gateway/limit-resets");

const FIRST_READ_TIMEOUT_MS = 8_000;
const USE_TIMEOUT_MS = 25_000;
const REREAD_TIMEOUT_MS = 6_000;
/** A provider's meter can lag behind the reset: one more reading, this much later. */
const RECHECK_DELAY_MS = 60_000;

export type UseLimitResetRequest = {
  profileId: string;
  resetId: string;
  /** The caller's id for this attempt; the same one repeats an unconfirmed attempt. */
  attemptId: string;
  /** Who asked, for the log: the operator, or the session whose card the operator approved. */
  by: string;
  /** Refuse when a reset was used on the account since then: a yes on an older card must not use another. */
  notUsedSince?: number;
};

export type UseLimitResetResult = {
  outcome: ProviderLimitResetOutcome;
  /** The account's usage as read after the use. */
  usage?: ProviderUsageSnapshot;
  /** The account's usage pause is lifted, in Arc and in its router. */
  cooldownCleared: boolean;
  /** A limit that stops the whole account still reads full. */
  stillBlocked: boolean;
  /** With `unknown`: until when the same attempt may be repeated. */
  retryUntil?: number;
};

export type UseLimitResetRefusal =
  | "not_available"
  | "unconfirmed_attempt"
  | "too_late"
  | "busy"
  | "not_saved"
  | "used_since";

export type UseLimitResetAnswer =
  | { ok: true; result: UseLimitResetResult }
  | { ok: false; error: UseLimitResetRefusal; message: string };

/** One account as the provider knows it, and the call that uses a reset on it. */
export type LimitResetTarget = {
  /** The provider's own account, the same whether Arc reaches it directly or through a router. */
  accountKey?: string;
  send: (attempt: LimitResetAttemptRecord) => Promise<ProviderLimitResetOutcome>;
};

export type UseLimitResetDeps = {
  heldSnapshot: (profileId: string) => ProviderUsageSnapshot | undefined;
  /** Undefined when the account can't be reached for a use. Uses nothing. */
  resolveTarget: (snapshot: ProviderUsageSnapshot) => Promise<LimitResetTarget | undefined>;
  claim: typeof claimLimitResetAttempt;
  settle: typeof settleLimitResetAttempt;
  /** A new reading of the account's usage and resets, past Arc's own floors. */
  reread: (snapshot: ProviderUsageSnapshot, used: boolean) => Promise<ProviderUsageSnapshot | undefined>;
  /** Lifts the account's usage pause in Arc and in its router; true when neither still holds it. */
  liftPause: (profileId: string, clearModelCooldowns: boolean) => Promise<boolean>;
  later: (work: () => Promise<void>, delayMs: number) => void;
  now: () => number;
};

/** The provider's workspace id for the account, by whichever way Arc reaches it. */
function workspaceIdOf(auth: ProviderAuth): string | undefined {
  if (!auth.virtualAccount) {
    return auth.accountId;
  }
  const credential = loadAuthProfileStoreForRuntime().profiles[auth.profileId ?? ""];
  return isVirtualAccountCredential(credential) ? credential.display?.accountId : undefined;
}

async function resolveTarget(snapshot: ProviderUsageSnapshot): Promise<LimitResetTarget | undefined> {
  const auths = await resolveProviderAuths({ providers: [snapshot.provider], config: loadConfig() });
  const auth = auths.find((entry) => entry.profileId === snapshot.profileId);
  const use = getProviderLimitResets(snapshot.provider)?.use;
  if (!auth?.token || auth.readSkip || !use) {
    return undefined;
  }
  const { first } = use;
  let ids: Readonly<Record<string, string>> = {};
  if (first) {
    const answer = await sendLimitResetCall({
      auth,
      call: first.call,
      fetchFn: fetch,
      timeoutMs: FIRST_READ_TIMEOUT_MS,
    }).catch(() => undefined);
    const read = answer && answer !== "not_sent" && answer.status === 200 ? first.ids(answer.body) : undefined;
    if (!read) {
      return undefined;
    }
    ids = read;
  }
  const account = Object.values(ids).join("/") || workspaceIdOf(auth);
  return {
    ...(account ? { accountKey: `${snapshot.provider}/${account}` } : {}),
    send: async ({ resetId, attemptId }) => {
      const answer = await sendLimitResetCall({
        auth,
        call: use.call,
        isUse: true,
        ids: { ...ids, resetId, attemptId },
        fetchFn: fetch,
        timeoutMs: USE_TIMEOUT_MS,
      });
      return answer === "not_sent" ? "not_usable" : answer ? use.outcome(answer) : "unknown";
    },
  };
}

async function rereadUsage(snapshot: ProviderUsageSnapshot, used: boolean): Promise<ProviderUsageSnapshot | undefined> {
  rereadUsageAfterLimitReset(snapshot.profileId ?? "", used);
  const summary = await loadProviderUsageSummary({ providers: [snapshot.provider], timeoutMs: REREAD_TIMEOUT_MS });
  const own = summary.providers.filter((entry) => entry.profileId === snapshot.profileId);
  await reconcileProviderUsageCooldowns({ ...summary, providers: own });
  return own[0];
}

async function liftAccountPause(profileId: string, clearModelCooldowns: boolean): Promise<boolean> {
  const store = loadAuthProfileStoreForRuntime();
  if (await clearProfileUsageAndRateLimitCooldowns({ store, profileId, clearModelCooldowns })) {
    emitCooldownEvent({ type: "cleared", profileId, provider: store.profiles[profileId]?.provider ?? profileId });
  }
  // The operator's yes covers the router's pause too: the router lifts one by switching the account off and on.
  const hold = await clearRouterAccountCooldown({ store, profileId, confirmSharedRouter: true });
  return hold?.routerStillHolding !== true;
}

const DEFAULT_DEPS: UseLimitResetDeps = {
  heldSnapshot: (profileId) => peekProviderUsageSnapshots().find((snapshot) => snapshot.profileId === profileId),
  resolveTarget,
  claim: claimLimitResetAttempt,
  settle: settleLimitResetAttempt,
  reread: rereadUsage,
  liftPause: liftAccountPause,
  later: (work, delayMs) => {
    setTimeout(() => void work(), delayMs).unref();
  },
  now: () => Date.now(),
};

const REFUSALS: Record<LimitResetClaimRefusal, [UseLimitResetRefusal, string]> = {
  unconfirmed_attempt: [
    "unconfirmed_attempt",
    "An earlier use of a reset on this account isn't confirmed yet. Repeat that one, or refresh the account's usage once it can't be repeated any more.",
  ],
  too_late: ["too_late", "It is too late to repeat this attempt safely. Check the account's usage instead."],
  reading_too_old: [
    "not_available",
    "A reset was used on this account since its resets were last read. Refresh its usage first.",
  ],
  used_since: ["used_since", "A reset was already used on this account since this was asked, so no other was used."],
  not_listed: ["not_available", "This reset can't be used from Arc now. Refresh the account's usage to see why."],
};

function refuse(error: UseLimitResetRefusal, message: string): UseLimitResetAnswer {
  return { ok: false, error, message };
}

/** The use running on each of Arc's accounts, so a second press joins it. One for the process, however it is loaded. */
const running = () =>
  resolveGlobalMap<string, { attemptId: string; answer: Promise<UseLimitResetAnswer> }>(
    Symbol.for("player-one.limit-resets.running"),
  );

/** Use one limit reset. Every refusal means that nothing was sent for this request. */
export async function useLimitReset(
  request: UseLimitResetRequest,
  deps: UseLimitResetDeps = DEFAULT_DEPS,
): Promise<UseLimitResetAnswer> {
  const inProgress = running().get(request.profileId);
  if (inProgress) {
    return inProgress.attemptId === request.attemptId
      ? await inProgress.answer
      : refuse("busy", "A reset is being used on this account right now. Wait for its answer.");
  }
  const answer = attemptUse(request, deps);
  running().set(request.profileId, { attemptId: request.attemptId, answer });
  try {
    return await answer;
  } finally {
    running().delete(request.profileId);
  }
}

async function attemptUse(request: UseLimitResetRequest, deps: UseLimitResetDeps): Promise<UseLimitResetAnswer> {
  const { profileId, resetId, attemptId } = request;
  const snapshot = deps.heldSnapshot(profileId);
  if (!snapshot) {
    return refuse("not_available", "Arc holds no usage reading for this account. Refresh its usage first.");
  }
  const target = await deps.resolveTarget(snapshot).catch(() => undefined);
  if (!target) {
    return refuse("not_available", "Arc couldn't reach this account at its provider, so it used nothing. Try again.");
  }
  const now = deps.now();
  const limitResets = currentLimitResets(snapshot.limitResets, now);
  const reset = limitResets?.resets.find((entry) => entry.id === resetId);
  const wanted: LimitResetAttemptRecord = {
    provider: snapshot.provider,
    profileId,
    ...(target.accountKey ? { accountKey: target.accountKey } : {}),
    resetId,
    attemptId,
    at: now,
    left: reset?.left ?? 0,
  };
  const usable = limitResets?.use === "arc" && reset?.usableNow === true;
  let claim;
  try {
    claim = await deps.claim(wanted, {
      limitResets,
      now,
      isUsable: usable,
      ...(request.notUsedSince !== undefined ? { notUsedSince: request.notUsedSince } : {}),
    });
  } catch {
    return refuse("not_saved", "Arc couldn't save this attempt first, so it used nothing. Try again shortly.");
  }
  if (!claim.ok) {
    return refuse(...REFUSALS[claim.error]);
  }
  const { attempt, repeat, alreadyUsed } = claim;
  const outcome = alreadyUsed
    ? "already_used"
    : settledOutcome(await target.send(attempt).catch(() => "unknown" as const), repeat);
  log.info(
    `evt=limit-reset-use profile=${profileId} reset=${resetId} attempt=${attemptId} repeat=${repeat} by=${request.by} outcome=${outcome}`,
  );
  const used = outcome === "used" || outcome === "already_used";
  if (outcome !== "unknown" && !alreadyUsed) {
    await deps.settle(attempt, used ? deps.now() : undefined).catch((error: unknown) => {
      log.warn(`evt=limit-reset-attempt-not-settled profile=${profileId} error=${String(error)}`);
    });
  }
  const after = await readAfterUse(snapshot, used, deps);
  return {
    ok: true,
    result: { outcome, ...after, ...(outcome === "unknown" ? { retryUntil: attempt.at + LIMIT_RESET_RETRY_MS } : {}) },
  };
}

/**
 * What a repeat proves. The provider counts one attempt id once, so `used` and `already_used` settle it. Any other
 * answer to a repeat is about this request and not the first one, which may have used the reset: still unknown.
 */
function settledOutcome(outcome: ProviderLimitResetOutcome, repeat: boolean): ProviderLimitResetOutcome {
  return !repeat || outcome === "used" || outcome === "already_used" ? outcome : "unknown";
}

const isFresh = (usage: ProviderUsageSnapshot | undefined): usage is ProviderUsageSnapshot =>
  usage !== undefined && !usage.error && !usage.refreshIssue && usage.stale !== true;

const hasFullModelLimit = (usage: ProviderUsageSnapshot) =>
  usage.windows.some(
    (window) => window.accountWide === false && (window.blocked === true || window.usedPercent >= 100),
  );

/** Read the account again, and lift its pause only on a fresh reading that shows no full limit on the account. */
async function readAfterUse(
  before: ProviderUsageSnapshot,
  used: boolean,
  deps: UseLimitResetDeps,
  isRecheck = false,
): Promise<Pick<UseLimitResetResult, "usage" | "cooldownCleared" | "stillBlocked">> {
  const usage = await deps.reread(before, used).catch(() => undefined);
  const fresh = isFresh(usage);
  const stillBlocked = fresh && isUsageSnapshotBlockedByWindows(usage, deps.now());
  // A pause on one model is lifted only when a model's limit was full before and none is now.
  const modelRefilled = fresh && hasFullModelLimit(before) && !hasFullModelLimit(usage);
  const cooldownCleared =
    used && fresh && !stillBlocked && (await deps.liftPause(before.profileId ?? "", modelRefilled).catch(() => false));
  if (used && !isRecheck && (stillBlocked || !fresh)) {
    deps.later(async () => {
      await readAfterUse(before, used, deps, true).catch(() => undefined);
    }, RECHECK_DELAY_MS);
  }
  return { ...(usage ? { usage } : {}), cooldownCleared, stillBlocked };
}
