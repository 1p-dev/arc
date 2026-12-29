import { noteAccountResting } from "../agents/auth-profiles/account-rest.js";
import {
  applyModelCooldownUpdate,
  getActiveModelCooldown,
  isNoLimitReason,
} from "../agents/auth-profiles/model-cooldowns.js";
import { recordProfileModelCooldown } from "../agents/auth-profiles/usage.js";
import { restAccountIfFullAsync } from "../agents/cooldown/on-failure.js";
import { classifyFailoverReasonFromHttpStatus } from "../agents/pi-embedded-helpers/errors.js";
import { recordVirtualAccountFailureTrace } from "../agents/providers/outbound-transport.js";
import { noteModelServedByAccount, recordModelRefusedByAccount } from "../canon/model-account-refusal.js";
import { isModelRefusalReason } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PoolLimit } from "./harness-pool/answer.js";
import { readAccountLimit, type Refusal } from "./harness-pool/limit-signal.js";
import { ModelWaitsForYesError } from "./harness-pool/model-yes.js";
import type { HarnessPool } from "./harness-pool/pool.js";
import { restAccountAtLimit } from "./harness-pool/resting.js";
import { routerUnreachableRefusal } from "./harness-pool/router-connection-health.js";
import { shouldTryNextAccount, type AccountAttempt, type AccountWalk } from "./protocol-proxy-account-walk.js";
import { ProtocolRequestError } from "./protocol-proxy-errors.js";
import { isVirtualTransportNetworkRefusal } from "./protocol-proxy-virtual-transport.js";

/**
 * One forwarded request tried on a provider's accounts until one serves it or none is left: the loop the model
 * endpoints that forward on the provider's own wire share. It knows no wire: `attempt` makes the call on one account
 * and says whether it was served or refused, and the endpoint answers in its own wire's words.
 *
 * Ruling 27 says every usable account is tried before a walk gives up, and the body is forwarded untouched, so the
 * walk is over accounts alone: the next account for the SAME model, never a different one. Whether a refusal is worth
 * another account is the canon reason policy's answer (`shouldTryNextAccount`). The first account's refusal is what
 * the caller sees when no sibling could be tried, and the LAST one's when siblings were tried and also refused,
 * because that is the state the instance actually ended in. One exception: when every other account rests and the pool
 * withholds its pool-wide answer because an account that refused for something that is not a limit is ready
 * (`PoolEnd`), a harness model call gets that account's refusal, which is why the pool could not serve it.
 *
 * A limit met on an account rests it for every caller (`harness-pool/resting.ts`), so the next request does not pay
 * for it again; what the refusal says is the provider's own reading (`harness-pool/limit-signal.ts`). A harness's
 * refusals also count toward the runtime's burst rule, as a chat turn's do; any other caller's rest an account only on
 * a window the provider stated, so an outside app that hammers a throttled account does not bench it for chat. A
 * harness's key carries its pool (`harness-pool/pool.ts`): the account it keeps, what it does at a limit, and the
 * session that waits.
 */

const log = createSubsystemLogger("gateway/protocol-proxy-account-attempts");

export type AttemptOutcome<T> = { served: T } | { refusal: Refusal };

export type AccountAttemptsResult<T> =
  /** An account served the request; the endpoint relays it. */
  | { served: T; profileId?: string }
  /** The refusal to relay as the upstream wrote it. */
  | { refusal: Refusal }
  /** The pool has no account to serve until one returns: the endpoint answers 429 with the reset, in its wire's words. */
  | { limit: PoolLimit }
  /** No account was handed out at all. */
  | { none: true };

const ACCOUNT_REFUSED = new Set<string | null>(["auth", "auth_permanent", "billing", "suspended"]);

/**
 * A pool-bound key's last refusal with the pool's notice: after a limit's own message, whose status, codes and reset a
 * client reads, or as a 503 when no account was called or the account itself was refused. Any other stays as it is.
 */
function withChatOffNotice(notice: string, refusal: Refusal | undefined, limit: boolean): Refusal | undefined {
  if (!refusal || (!limit && ACCOUNT_REFUSED.has(classifyFailoverReasonFromHttpStatus(refusal.status, refusal.body)))) {
    throw new ProtocolRequestError(503, notice);
  }
  try {
    const body = JSON.parse(refusal.body) as { error?: { message?: unknown } } | null;
    if (limit && body?.error && typeof body.error.message === "string") {
      body.error.message = `${body.error.message}\n\n${notice}`;
      return { ...refusal, body: JSON.stringify(body) };
    }
  } catch {
    // Not JSON: relayed as the provider wrote it.
  }
  return refusal;
}

export async function attemptAccounts<T>(params: {
  provider: string;
  cfg?: PlayerOneConfig;
  pool: HarnessPool;
  walk: AccountWalk;
  /**
   * Only a model call says something about an account's usage. A refused token count rests no account and sets no
   * session waiting, and a served one leaves the key's account and its wait as they are.
   */
  modelCall: boolean;
  /**
   * The request carries state bound to the account it is on (a Responses session's encrypted reasoning): a passing
   * limit that rests nothing is relayed for the caller to ride out on that account, not walked past to an account that
   * would refuse the state. A limit that rests the account still moves on, as it must.
   */
  boundToAccount?: boolean;
  /** Optional canonical model id for per-account/per-model cooldowns on `profile.via` accounts. */
  modelId?: string;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  attempt: (account: AccountAttempt) => Promise<AttemptOutcome<T>>;
}): Promise<AccountAttemptsResult<T>> {
  const { provider, cfg, pool, walk, modelCall } = params;
  let refusal: Refusal | undefined;
  let lastNonLimitRefusal: Refusal | undefined;
  let lastWasLimit = false;
  const answer = async (limit: PoolLimit | undefined): Promise<AccountAttemptsResult<T>> => {
    if (!limit) {
      return refusal ? { refusal } : { none: true };
    }
    if (modelCall) {
      await pool.announce(limit, Date.now());
    }
    return { limit };
  };
  for (;;) {
    const account = await walk.next();
    if (!account) {
      if (refusal === undefined && walk.routerUnreachable?.()) {
        return { refusal: routerUnreachableRefusal() };
      }
      if (pool.chatOffNotice) {
        refusal = withChatOffNotice(pool.chatOffNotice, refusal, lastWasLimit);
      }
      const last = refusal === undefined ? "none" : lastWasLimit ? "limit" : "other";
      const end = pool.limitAtEnd(last, modelCall);
      // Only when the pool withheld its answer for a ready account that refused (the pool decides for whom): a
      // throttle that rested nothing leaves the last refusal as the answer, for the harness to ride out.
      if (end && "refusedReady" in end && lastNonLimitRefusal) {
        return { refusal: lastNonLimitRefusal };
      }
      const limit = end && "limit" in end ? end.limit : undefined;
      if (pool.modelWaits && last !== "other") {
        // The next account to try is one the operator has not said yes to for this model: they are asked.
        const waits = await pool.modelWaits(modelCall);
        if (waits !== undefined && !limit && last === "none") {
          throw new ModelWaitsForYesError(waits);
        }
      }
      return await answer(limit);
    }
    const outcome = await params.attempt(account);
    if ("served" in outcome) {
      if (modelCall) {
        await pool.served(account.profileId);
        if (params.modelId && account.profileId) {
          noteModelServedByAccount({ provider, modelId: params.modelId, profileId: account.profileId });
        }
      }
      return { served: outcome.served, ...(account.profileId ? { profileId: account.profileId } : {}) };
    }
    refusal = account.profileId ? { ...outcome.refusal, profileId: account.profileId } : outcome.refusal;
    if (modelCall && params.modelId && account.profileId && refusesModel(refusal)) {
      // The account no longer counts as offering the model for a harness's start; the walk's own answer is unchanged.
      recordModelRefusedByAccount({
        provider,
        modelId: params.modelId,
        profileId: account.profileId,
        kind: "not_found",
      });
    }
    // Every refused send is logged where it is handled: status, where it went and the account, never the body or the
    // key (T-1206: refused calls left no line, so a key sent to the wrong host could not be ruled in or out).
    log.warn(
      `proxy account attempt refused provider=${provider} model=${params.modelId ?? "-"} ` +
        `profile=${account.profileId ?? "-"} status=${refusal.status} ` +
        `destination=${refusal.destination ?? (refusal.routerUnreachable ? "router (unreachable)" : "-")}`,
    );
    if (account.virtualTransport) {
      const now = params.now?.() ?? Date.now();
      const networkError = isVirtualTransportNetworkRefusal(refusal);
      const modelId = params.modelId ?? account.virtualTransport.modelId;
      const classified = account.virtualTransport.classifyError({
        ...(networkError ? { networkError: true } : { status: refusal.status }),
        message: refusal.body,
        headers: refusal.headers,
        modelId,
        profileId: account.profileId,
        modelServedByAccount: true,
        now,
      });
      recordVirtualAccountFailureTrace(classified.trace, {
        secrets: [account.apiKey], // secret-scan-ok: runtime credential passed for redaction
      });

      if (classified.kind === "connection_unreachable") {
        // Adapter already recorded the 20 s connectionHealth hold: fail over immediately
        // to direct or other-router accounts without cooling sibling accounts on this router.
        walk.skipRouterConnection?.(account.virtualTransport.via.connectionProfileId);
        if (account.profileId) {
          pool.accountRefused(account.profileId);
        }
        walk.liftRestriction();
        lastNonLimitRefusal = refusal;
        lastWasLimit = false;
        log.debug?.(
          `virtual router ${account.virtualTransport.via.connectionProfileId} unreachable (${classified.reason}), skipping sibling accounts`,
        );
        continue;
      }

      if (classified.kind === "account_model_cooldown") {
        if (modelCall && account.profileId) {
          try {
            await recordProfileModelCooldown({
              store: walk.store,
              profileId: account.profileId,
              modelId,
              until: classified.retryAt,
              ...(classified.trace.retryAfterSec !== undefined ? { untilGiven: true } : {}),
              reason: classified.reason,
              traceId: classified.trace.traceId,
              upstreamError: classified.trace.upstreamError,
              agentDir: walk.agentDir,
              now,
            });
          } catch {
            // Fall through to in-memory update below.
          }
          if (!getActiveModelCooldown(walk.store, account.profileId, modelId, now)) {
            const updatedStats = applyModelCooldownUpdate(walk.store.usageStats?.[account.profileId], {
              modelId,
              until: classified.retryAt,
              ...(classified.trace.retryAfterSec !== undefined ? { untilGiven: true } : {}),
              reason: classified.reason,
              traceId: classified.trace.traceId,
              upstreamError: classified.trace.upstreamError,
              now,
            });
            if (updatedStats) {
              walk.store.usageStats = { ...walk.store.usageStats, [account.profileId]: updatedStats };
            }
          }
          if (!isNoLimitReason(classified.reason)) {
            await restAccountIfFullAsync({
              provider: account.provider ?? provider,
              profileId: account.profileId,
              store: walk.store,
              now,
              agentDir: walk.agentDir,
              cfg,
            }).catch(() => {
              // Fail-open bookkeeping: the refused model rests either way.
            });
          }
        }
        lastWasLimit = true;
        const stay = account.profileId
          ? pool.limitMet(account.profileId, { until: classified.retryAt, reason: classified.reason, modelId })
          : undefined;
        if (stay) {
          return await answer(stay.answer);
        }
        walk.liftRestriction();
        log.debug?.(
          `virtual account ${account.profileId ?? "unknown"} model-cooled for ${modelId} (${classified.reason}), trying next`,
        );
        continue;
      }

      // A suspended account refuses like a dead sign-in here: skip it and try the next one.
      if (classified.kind === "auth_expired" || classified.kind === "account_suspended") {
        if (account.profileId) {
          pool.accountRefused(account.profileId);
        }
        walk.liftRestriction();
        lastNonLimitRefusal = refusal;
        lastWasLimit = false;
        continue;
      }

      if (classified.kind === "model_not_found") {
        return { refusal };
      }

      // The router is resting the account after a provider overload. No limit, so nothing is recorded, but a harness
      // set to wait stays on its account as it does at one, and is answered with this refusal.
      if (classified.kind === "upstream_error" && classified.pausedUntil !== undefined) {
        if (modelCall && account.profileId) {
          noteAccountResting({ profileId: account.profileId, modelId, until: classified.pausedUntil, now });
        }
        if (account.profileId && pool.limitMet(account.profileId, undefined, "paused")) {
          return { refusal };
        }
        walk.liftRestriction();
        lastNonLimitRefusal = refusal;
        lastWasLimit = false;
        continue;
      }

      if (classified.retryable || shouldTryNextAccount(refusal.status, refusal.body)) {
        if (account.profileId) {
          pool.accountRefused(account.profileId);
        }
        walk.liftRestriction();
        lastNonLimitRefusal = refusal;
        lastWasLimit = false;
        continue;
      }
      return { refusal };
    }
    const now = params.now?.() ?? Date.now();
    const limitProvider = account.provider ?? provider;
    const stated = readAccountLimit({ provider: limitProvider, refusal, cfg, now });
    lastWasLimit = stated.kind !== "none";
    const rests = modelCall && (pool.caller !== undefined || stated.kind === "account");
    const rest =
      account.profileId && rests
        ? await restAccountAtLimit({
            limit: stated,
            provider: limitProvider,
            profileId: account.profileId,
            store: walk.store,
            agentDir: walk.agentDir,
            cfg,
            now,
          })
        : undefined;
    if (stated.kind === "model") {
      // A limit on one model rests nothing, so the walk can't read it off the account.
      walk.releaseHoldAtLimit?.();
    }
    const stay = account.profileId && lastWasLimit ? pool.limitMet(account.profileId, rest) : undefined;
    if (stay) {
      return await answer(stay.answer);
    }
    const rotate = shouldTryNextAccount(refusal.status, refusal.body);
    if (!rotate || (params.boundToAccount && lastWasLimit && !rest)) {
      return { refusal };
    }
    if (account.profileId && !lastWasLimit) {
      // This account cannot serve the request, and time will not change that: the key leaves it, and a harness held
      // to it is held no longer.
      pool.accountRefused(account.profileId);
      walk.liftRestriction();
      lastNonLimitRefusal = refusal;
    }
    log.debug?.(`${refusal.status} from ${provider} on one account, trying the next`);
  }
}

/** A refusal of the model itself, by the same reading chat gives it (`classifyFailoverReasonFromHttpStatus`). */
function refusesModel(refusal: Refusal): boolean {
  return isModelRefusalReason(classifyFailoverReasonFromHttpStatus(refusal.status, refusal.body));
}
