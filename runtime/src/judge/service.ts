import { performance } from "node:perf_hooks";
import { ensureAuthProfileStore, withAuthProfileStoreReadScope } from "../agents/auth-profiles/store.js";
import { clearProfileBillingDisable } from "../agents/auth-profiles/usage.js";
import { emitCooldownEvent } from "../agents/cooldown/events.js";
import { createDirectProviderAccountFailureReporter } from "../agents/cooldown/provider-account-failure.js";
import { FailoverError } from "../agents/failover-error.js";
import { modelKey } from "../agents/model-key.js";
import {
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isVendorSuspensionErrorMessage,
} from "../agents/pi-embedded-helpers/failover-matches.js";
import { describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import {
  accountUseRefusalOfReason,
  isProviderSwitchedOff,
  providerAccessDepsForStore,
  providerAccessStatus,
  providerEndpoint,
  type ProviderAccess,
  type ProviderAccessUse,
  type ProviderAccount,
  resolveProviderAccess,
  rowUse,
} from "../agents/providers/provider-access.js";
import { logKindRouteDecision } from "../agents/routing/decision-log.js";
import type { HelperModelContext } from "../agents/routing/helper-model.runtime.js";
import {
  describeKindDrop,
  isTurnedOff,
  resolveKindOrder,
  turnedOffRefusal,
  type KindOrder,
  type KindStoredLists,
} from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindAccountFacts } from "../agents/routing/kind-sources.js";
import { DEFAULT_ACCOUNT_POOL_ID } from "../agents/routing/pools-store.js";
import { readKindLists, readOperatorIgnoredModelKeys } from "../agents/routing/store.js";
import { effectiveTurnUseContext } from "../agents/turn-use-scope.js";
import {
  validateJudgementRequest,
  type JudgementQuestions,
  type JudgementResult,
  type JudgementState,
} from "../canon/judgement-contract.js";
import {
  curatedDispatchModelId,
  curatedJudgementChain,
  curatedJudgementLimits,
  curatedTokenizerFamily,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { recordLoopHolder } from "../infra/loop-holders.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { TurnUseContext } from "../sessions/turn-use-context.js";
import { billingRecheckStore, noteBillingRecheck } from "./billing-recheck.js";
import { fitsJudgeBudget, type JudgeBudget, judgeBudgetFor } from "./budget.js";
import {
  judgementAdapters,
  judgementChain,
  judgementOfferedRefs,
  judgementOptInRefs,
  judgementProviderIds,
} from "./judgement-providers.js";
import { PROBE_DEADLINE_MS, PROBE_QUESTIONS, PROBE_STATE } from "./probe-question.js";
import { finalRoundRequest, type JudgeSplitMode, mergeSplit, planSplit } from "./split.js";
import { JudgementError, type JudgementAdapter, type JudgementAdapterResponse } from "./types.js";

/**
 * The judge service: one owner for "ask a decision model", read by the `judge`
 * agent tool and (next) the Flowdown judge verb.
 *
 * It names no provider and no model. The catalogue's judgement chain says which
 * providers exist and which model each leads with; the first one that is
 * connected, not switched off by the operator, has an account that can serve
 * (the account rule chat dispatch uses: an account the operator switched off,
 * or one cooling down, never serves) and has an adapter wins, unless a call
 * pins a model. The order is the Decision Models page's routable list, which
 * the kind resolver (agents/routing/kind-resolver.ts) reads together with the
 * catalogue's default and the operator's provider order, passing over a model
 * the operator ignored or placed in the not-routable list. Which providers and adapters
 * exist is judge/judgement-providers.ts: the catalogue's, each on the wire its
 * file names (judge/wires.ts), then the decisions endpoints connected here.
 *
 * A model graded `judgement: "limited"` (OpenAI's gpt-6-luna through its
 * Decisions API, a gateway's decision models) is a FALLBACK: the chain takes it
 * after the `native` rows and the decisions endpoints, so the system judges
 * whenever it has access to any decision model (operator, 2026-11-08). Search
 * ranking takes the connected decision model before the chat pick, so an
 * OpenAI key alone now ranks search through the Decisions API.
 *
 * THE ACCOUNT'S PLACE FOR DECISIONS (routing experience; Frank, 2026-11-14:
 * no automatic part uses a non-routable model by its own choice). A provider
 * whose every key the operator kept out of decisions is in the lower list
 * (`kindAccountFacts`, the one helper every kind reads), so an unpinned call
 * never picks it. The account a call runs on is chosen for decisions too: a
 * model the list picked by itself never runs on a key kept out of them, while
 * a model the call names, or the operator allowed, may.
 *
 * FALLBACK ON FAILURE, like routing: a call that pins no model and fails on its
 * target (a refused key, a spent account, an outage or an unreadable answer)
 * moves to the next usable model in the chain, inside the same deadline. A
 * pinned call never moves: its caller tuned a threshold against that model.
 * Every result names the provider and model that answered.
 *
 * Every call carries an OVERALL deadline. TypeSafe's own SDK allows ten seconds
 * per attempt with two retries and no total budget, which is thirty seconds a
 * flow step or an agent turn cannot afford; here the deadline bounds the
 * retries, not the other way round.
 */

/** The providers the judge can call: the ones with an adapter, catalogue and decisions endpoints alike. */
export function judgementAdapterProviders(): string[] {
  return judgementProviderIds();
}

const log = createSubsystemLogger("judge");

const DEFAULT_DEADLINE_MS = 20_000;
const RETRY_DELAYS_MS = [300, 900] as const;

function recordJudgeSetup(startedAtMs: number): void {
  const elapsed = Math.round(performance.now() - startedAtMs);
  if (elapsed >= 1) {
    recordLoopHolder("judge:setup", elapsed);
  }
}

export interface JudgementTarget {
  provider: string;
  model: string;
}

/**
 * Whether a provider's stored accounts can serve a call, and which one would.
 * `accounts-off`: every account is switched off by the operator;
 * `accounts-unavailable`: none can serve for another reason (cooling down,
 * failed). The rule is the provider access seam's (agents/providers/
 * provider-access.ts), which is also where a judgement call's key comes from.
 */
export type JudgementAccount =
  | ProviderAccount
  /** Every account that could serve is refused for this turn by its own switch, or the turn's pool holds none: the seam's sentence names it. */
  | { usable: false; reason: "accounts-refused-for-turn"; message: string };

/**
 * The account a judgement call on `provider` would use, as the provider access
 * seam answers it: the API-key account chosen by the rule chat dispatch uses
 * (an account the operator switched off, or one cooling down, never serves),
 * or why none can. A provider with no account reads as usable here, because
 * `isConnected` answers for it. With a use (`kind: "judgement"`), a key kept
 * out of decisions is passed over, and an automatic call with every key kept
 * out is refused (`accounts-kept-out`).
 */
export function judgementAccountFor(
  provider: string,
  params: { cfg?: PlayerOneConfig; agentDir?: string } & ProviderAccessUse,
): JudgementAccount {
  const status = providerAccessStatus({ ...params, provider });
  if (status.ok) {
    return { usable: true, profileId: status.profileId };
  }
  if (status.reason === "not-connected") {
    return { usable: true };
  }
  if (status.reason === "kept-out") {
    return { usable: false, reason: "accounts-kept-out" };
  }
  // A turn's own refusal, or a pool that holds none of the provider's accounts: the seam's sentence names the account
  // (and the pool), and the chain moves to its next row or the caller's own fallback, never to another pool's account.
  // An `unavailable` with a sentence is the chat's pools that can't be read: it says how to fix them.
  if (
    accountUseRefusalOfReason(status.reason) !== undefined ||
    status.reason === "not-in-pool" ||
    (status.reason === "unavailable" && status.message)
  ) {
    return {
      usable: false,
      reason: "accounts-refused-for-turn",
      message: status.message ?? describeConnectionUnavailable(provider, status.reason, params.turnContext),
    };
  }
  return { usable: false, reason: status.reason === "switched-off" ? "accounts-off" : "accounts-unavailable" };
}

/** Seams a test replaces; production uses the real catalogue, auth and store. */
export interface JudgeServiceDeps {
  chain: () => string[];
  /** The `provider/model` refs that can judge only when chosen or pinned (never from the chain). Absent: none. */
  optIns?: () => string[];
  adapters: readonly JudgementAdapter[];
  isConnected: (provider: string) => boolean;
  isSwitchedOff: (provider: string) => boolean;
  /**
   * The account a call would use (judgementAccountFor). `use` is the call's (`kind: "judgement"`, chosen on purpose or
   * by the list); absent, the connection as a page reads it. Absent: nothing is known against any account.
   */
  account?: (provider: string, use?: ProviderAccessUse) => JudgementAccount;
  /** The provider's API key: `profileId`'s when an account was chosen, else the provider's own resolution, for `use`. */
  resolveApiKey: (provider: string, profileId?: string, use?: ProviderAccessUse) => Promise<string | undefined>;
  /** Full provider-access resolution carrying `{ apiKey, baseUrl, wireModelId, fetch }` for virtual-account transports. */
  resolveAccess?: (provider: string, profileId?: string, use?: ProviderAccessUse) => Promise<ProviderAccess>;
  resolveBaseUrl: (provider: string) => string | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  fetchFn?: typeof fetch;
  /** A model's budget for one call (its row's limits, budget.ts judgeBudgetFor); tests hand in small ones. */
  budget?: (provider: string, model: string) => JudgeBudget;
  /** The id to send for a named `provider/model` (a superseded id runs as its successor): the probe's. */
  dispatchModelId?: (provider: string, model: string) => string;
  /** The tokenizer family a request is counted in (the catalogue's for the model). */
  tokenizerFamily?: (provider: string, model: string) => string;
  /** The chain's `native` rows: the first tier of the default order. Absent: every chain row is one tier. */
  native?: () => readonly string[];
  /** Every `provider/model` the Decision Models page offers beyond the chain's rows (a provider's other native models). Absent: none. */
  offered?: () => string[];
  /** What the operator placed in the Decision Models lists. Absent: nothing, the default order. */
  kindLists?: () => KindStoredLists;
  /** The operator's provider order, best first. Absent: none. */
  providerOrder?: () => readonly string[];
  /** The models the operator ignored, as `provider/model` keys: off for the judge as for chat. Absent: none. */
  ignored?: () => ReadonlySet<string>;
  /**
   * The account level of the Decision Models rows: why a provider's keys are kept out of decisions, from their stored
   * place, and whether those keys can bill (`kindAccountFacts`). Absent: no account is kept out.
   */
  accountFacts?: KindAccountFacts;
  /**
   * Record a wire failure (billing, auth, genuine rate limit) against the auth
   * profile that supplied the credential, so `providers.health` surfaces
   * account attention and subsequent calls route around the failing account.
   */
  recordFailure?: (params: { target: JudgementTarget; profileId?: string; error: JudgementError }) => Promise<void>;
  /**
   * Told of a model a decision call would have used but for its provider's accounts: asks one that is resting for billing
   * whether it serves again, beside the call and never holding it (billing-recheck.ts). `use` is the call's, and `deps`
   * the ones it runs on. Absent: a billing rest runs its time.
   */
  recheckBilling?: (target: JudgementTarget, use: () => ProviderAccessUse, deps: JudgeServiceDeps) => void;
}

/**
 * Translate a wire JudgementError into a FailoverError when the adapter already
 * proved billing or auth, so the canonical failure reporter benches the profile
 * under the right reason even when the vendor message uses unusual phrasing.
 */
function judgementErrorForAccountReport(error: JudgementError, target: JudgementTarget): Error {
  if (error.kind === "account" && (error.billing || error.status === 402 || isBillingErrorMessage(error.message))) {
    return new FailoverError(error.message, {
      reason: "billing",
      provider: target.provider,
      model: target.model,
      status: error.status,
    });
  }
  if (error.kind === "auth") {
    const reason = isVendorSuspensionErrorMessage(error.message)
      ? "suspended"
      : isAuthPermanentErrorMessage(error.message)
        ? "auth_permanent"
        : "auth";
    return new FailoverError(error.message, {
      reason,
      provider: target.provider,
      model: target.model,
      status: error.status,
    });
  }
  return error;
}

/**
 * The one pool a judgement call pays from: the turn's (`TurnUseContext.poolId`, from the run's scope), else the `poolId`
 * a caller outside any turn scope names for its chat, else none (Default Pool). Every step of a call reads this answer:
 * the lists, the account, the key, a prepared target's reuse and the failover chain. A pool the caller names never
 * replaces the turn's.
 */
function withJudgePool<T extends { poolId?: string }>(params: T): T {
  const poolId = effectiveTurnUseContext(undefined).poolId || params.poolId?.trim().toLowerCase() || undefined;
  if (poolId === params.poolId) {
    return params;
  }
  const { poolId: _named, ...rest } = params;
  return (poolId ? { ...rest, poolId } : rest) as T;
}

/**
 * Production wiring: a decision provider is used on its connection and on
 * nothing else, through the provider access seam (agents/providers/
 * provider-access.ts): connected means it has an account in the credential
 * store, and its key and endpoint are the seam's. A key in the environment or
 * inline in the config is never used (operator, 2026-11-12).
 */
export function productionDeps(called: {
  cfg?: PlayerOneConfig;
  agentDir?: string;
  poolId?: string;
}): JudgeServiceDeps {
  const params = withJudgePool(called);
  // Memoize synchronous per-provider and store lookups for the lifetime of this
  // single resolution pass: `judgementCandidates` and `accountUse` query every
  // chain/offered provider repeatedly on the same tick, and each uncached check
  // walks provider manifests + auth stores synchronously.
  let cachedChain: string[] | undefined;
  let cachedOffered: string[] | undefined;
  let cachedKindLists: KindStoredLists | undefined;
  let cachedProviderOrder: readonly string[] | undefined;
  let cachedIgnored: ReadonlySet<string> | undefined;
  const connectedCache = new Map<string, boolean>();
  const switchedOffCache = new Map<string, boolean>();
  const accountCache = new Map<string, JudgementAccount>();

  return {
    chain: () => (cachedChain ??= judgementChain()),
    optIns: judgementOptInRefs,
    adapters: judgementAdapters(),
    isConnected: (provider) => {
      const existing = connectedCache.get(provider);
      if (existing !== undefined) {
        return existing;
      }
      const answer = providerAccessStatus({
        provider,
        cfg: params.cfg,
        agentDir: params.agentDir,
        ...(params.poolId ? { poolId: params.poolId } : {}),
      });
      const connected = answer.ok || answer.reason !== "not-connected";
      connectedCache.set(provider, connected);
      return connected;
    },
    isSwitchedOff: (provider) => {
      const existing = switchedOffCache.get(provider);
      if (existing !== undefined) {
        return existing;
      }
      const switchedOff = isProviderSwitchedOff(provider);
      switchedOffCache.set(provider, switchedOff);
      return switchedOff;
    },
    account: (provider, use) => {
      if (use?.turnContext !== undefined) {
        return judgementAccountFor(provider, { ...params, ...use });
      }
      const cacheKey = use ? `${provider}\u0000${JSON.stringify(use)}` : provider;
      const existing = accountCache.get(cacheKey);
      if (existing !== undefined) {
        return existing;
      }
      const resolved = judgementAccountFor(provider, { ...params, ...use });
      accountCache.set(cacheKey, resolved);
      return resolved;
    },
    // The account `account` chose, for the same use, so a key kept out of decisions is never read for a list's pick.
    resolveApiKey: async (provider, profileId, use) => {
      const access = await resolveProviderAccess({
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...use,
        provider,
        cfg: params.cfg,
        agentDir: params.agentDir,
        preferredProfile: profileId,
      });
      return access.ok ? access.apiKey : undefined;
    },
    resolveAccess: async (provider, profileId, use) =>
      await resolveProviderAccess({
        ...(params.poolId ? { poolId: params.poolId } : {}),
        ...use,
        provider,
        cfg: params.cfg,
        agentDir: params.agentDir,
        preferredProfile: profileId,
      }),
    resolveBaseUrl: (provider) => providerEndpoint(provider),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    dispatchModelId: curatedDispatchModelId,
    native: curatedJudgementChain,
    offered: () => (cachedOffered ??= judgementOfferedRefs()),
    kindLists: () => (cachedKindLists ??= readKindLists("judgement")),
    providerOrder: () => {
      if (cachedProviderOrder !== undefined) {
        return cachedProviderOrder;
      }
      cachedProviderOrder = productionKindSources("judgement", {
        agentDir: params.agentDir,
        ...(params.poolId ? { poolId: params.poolId } : {}),
      }).providerOrder();
      return cachedProviderOrder;
    },
    ignored: () => (cachedIgnored ??= readOperatorIgnoredModelKeys()),
    accountFacts: kindAccountFacts({
      kind: "judgement",
      agentDir: params.agentDir,
      ...(params.poolId ? { poolId: params.poolId } : {}),
    }),
    recordFailure: async ({ target, profileId, error }) => {
      if (error.kind !== "account" && error.kind !== "auth" && error.kind !== "transient") {
        return;
      }
      const reporter = createDirectProviderAccountFailureReporter({
        provider: target.provider,
        profileId,
        modelId: target.model,
        cfg: params.cfg,
        agentDir: params.agentDir,
      });
      if (!reporter) {
        return;
      }
      await reporter.report(judgementErrorForAccountReport(error, target));
    },
    recheckBilling: (target, use, deps) => recheckBillingRest(target, use, params, deps),
  };
}

/**
 * Asks the account a call on `target` would use, were it not resting for billing, one tiny question, and puts it back
 * in use when it answers. The account is chosen by the call's own rules (its turn, pool, kind and switches), from the
 * store with only the due billing rests lifted. Returns at once and never throws: the call goes on without it.
 */
function recheckBillingRest(
  target: JudgementTarget,
  use: () => ProviderAccessUse,
  params: { cfg?: PlayerOneConfig; agentDir?: string; poolId?: string },
  deps: JudgeServiceDeps,
): void {
  try {
    const { provider, model } = target;
    const { cfg, agentDir, poolId } = params;
    const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
    const now = deps.now();
    const recheck = billingRecheckStore({ store, provider, agentDir, now });
    if (!recheck) {
      return;
    }
    const access = { ...(poolId ? { poolId } : {}), ...use(), provider, cfg, agentDir };
    const accessDeps = providerAccessDepsForStore(recheck.store);
    const status = providerAccessStatus(access, accessDeps);
    if (!status.ok || !recheck.due.has(status.profileId)) {
      return;
    }
    const { profileId } = status;
    noteBillingRecheck({ agentDir, profileId, now });
    const ask = async () => {
      await judge(
        {
          state: PROBE_STATE,
          questions: PROBE_QUESTIONS,
          model: `${provider}/${model}`,
          cfg,
          agentDir,
          ...(poolId ? { poolId } : {}),
          deadlineMs: PROBE_DEADLINE_MS,
          retries: false,
        },
        {
          ...deps,
          account: () => ({ usable: true, profileId }),
          resolveAccess: () => resolveProviderAccess({ ...access, preferredProfile: profileId }, accessDeps),
          // A refusal changes nothing: the account keeps the rest it has.
          recordFailure: undefined,
          recheckBilling: undefined,
        },
      );
      const lifted = await clearProfileBillingDisable({ store, profileId, agentDir });
      if (lifted) {
        emitCooldownEvent({ type: "cleared", profileId, provider });
      }
      log.info(`evt=billing_recheck_ok provider=${provider} profile=${profileId} lifted=${lifted}`);
    };
    void ask().catch((error: unknown) => {
      const kind = error instanceof JudgementError ? error.kind : "unknown";
      log.debug(`evt=billing_recheck_refused provider=${provider} profile=${profileId} kind=${kind}`);
    });
  } catch {
    // The recheck is beside the call: whatever stops it, the call goes on.
  }
}

/** Why a provider in the chain cannot be used, or undefined when it can. */
function blockedBy(provider: string, deps: JudgeServiceDeps): string | undefined {
  if (!deps.adapters.some((adapter) => adapter.provider === provider)) {
    return "has no adapter";
  }
  if (!deps.isConnected(provider)) {
    return "is not connected";
  }
  if (deps.isSwitchedOff(provider)) {
    return "is switched off";
  }
  const account = deps.account?.(provider);
  if (account && !account.usable) {
    if (account.reason === "accounts-refused-for-turn") {
      // One clause of the list `notUsableMessage` joins with semicolons: the sentence without its closing stop.
      return `is refused for this turn: ${account.message.replace(/\.$/, "")}`;
    }
    return account.reason === "accounts-off" ? "has every account switched off" : "has no account that can serve now";
  }
  return undefined;
}

function isIgnored(target: JudgementTarget, deps: JudgeServiceDeps): boolean {
  return deps.ignored?.().has(modelKey(target.provider, target.model)) ?? false;
}

/** The operator turned the model off for decisions: it answers nothing, named or not. */
function isOff(target: JudgementTarget, deps: JudgeServiceDeps): boolean {
  return isTurnedOff(deps.kindLists?.() ?? {}, modelKey(target.provider, target.model));
}

/** A model a pin cannot reach: ignored, or turned off for decisions. */
function servesNothing(target: JudgementTarget, deps: JudgeServiceDeps): boolean {
  return isIgnored(target, deps) || isOff(target, deps);
}

/**
 * The targets a call that names its model may reach: every chain row whose
 * provider can serve, whatever its place in the lists. A pin is checked against
 * the ignore at the end (`judgementCandidates`), not here, because the pinned
 * model need not be the row that shows the provider is usable.
 */
function usableTargets(deps: JudgeServiceDeps): JudgementTarget[] {
  return deps
    .chain()
    .map(splitRef)
    .filter((target) => blockedBy(target.provider, deps) === undefined);
}

/**
 * The Decision Models lists as the resolver reads them: the chain's rows are
 * the default routable order (native first), the opt-in rows are offered only,
 * and what the operator placed goes first. The one place the unpinned order is
 * decided.
 */
export function judgementKindOrder(deps: JudgeServiceDeps): KindOrder {
  const native = new Set(deps.native?.() ?? []);
  const chain = deps.chain();
  const inChain = new Set(chain);
  const ignored = deps.ignored?.() ?? new Set<string>();
  const row = (ref: string, extra: { tier: number; offeredOnly?: true }) => ({
    key: ref,
    provider: splitRef(ref).provider,
    ...extra,
  });
  const offered = [...(deps.optIns?.() ?? []), ...(deps.offered?.() ?? [])].filter(
    (ref, at, all) => !inChain.has(ref) && all.indexOf(ref) === at,
  );
  return resolveKindOrder({
    kind: "judgement",
    rows: [
      // The native rows are the first tier, where the operator's provider order applies. Every other chain row
      // is a tier of its own, so the order the chain gave them (rank, endpoints first) is never reshuffled.
      ...chain.map((ref, index) => row(ref, { tier: native.has(ref) ? 0 : 1 + index })),
      ...offered.map((ref) => row(ref, { tier: chain.length + 1, offeredOnly: true })),
    ],
    stored: deps.kindLists?.() ?? { routable: [], notRoutable: [] },
    facts: {
      providerOrder: deps.providerOrder?.() ?? [],
      providerBlock: (candidate) => blockedBy(candidate.provider, deps),
      ignored: (candidate) => ignored.has(modelKey(splitRef(candidate.key).provider, splitRef(candidate.key).model)),
      // The account's place for decisions: a provider whose every key is kept out is in the lower list, and so is a
      // model the operator allowed on keys that bill and were never allowed for decisions.
      ...deps.accountFacts,
    },
  });
}

/**
 * How the account of a call on `target` is chosen for decisions. A model the
 * call names (a pin), or one the operator allowed, is chosen on purpose: a key
 * kept out of decisions serves it when no other key can. A model the list
 * picked by itself (an unpinned call's, or a helper job's pin of the list's own
 * pick, `automatic`) never runs on a key kept out of decisions. Allowed is the
 * list's verdict, not the raw switch: a model allowed on keys that bill and
 * were never allowed for decisions waits for the operator's OK (canon
 * `needsOk`), so it is not chosen on purpose by its switch alone.
 */
function accountUse(
  target: JudgementTarget,
  params: { model?: string; automatic?: boolean },
  deps: JudgeServiceDeps,
): ProviderAccessUse {
  const named = Boolean(params.model?.trim()) && params.automatic !== true;
  const key = `${target.provider}/${target.model}`;
  const allowed =
    !named && judgementKindOrder(deps).routable.some((state) => state.row.key === key && state.decidedBy === "allowed");
  return rowUse("judgement", { named, allowed, modelId: target.model });
}

/**
 * Rechecks the billing rests a decision has to pass over (`recheckBilling`). Only a decision being made now comes here,
 * in its own turn and pool: `judge()`, a prepared target, and a helper job choosing its model (`forCall`). Looking up
 * which model would answer asks nothing.
 */
function recheckForCall(
  params: { model?: string; automatic?: boolean },
  reached: JudgementTarget | undefined,
  deps: JudgeServiceDeps,
): void {
  if (!deps.recheckBilling) {
    return;
  }
  const pinned = params.model?.trim();
  if (pinned && !params.automatic) {
    recheckPinned(pinned, reached, params, deps);
  } else {
    // A pin that is the list's own pick (`automatic`) passed over the same rows as an unpinned call.
    recheckPassedOver(params, deps);
  }
}

/** Rechecks each provider the list would have used before the one it settled on. */
function recheckPassedOver(params: { model?: string; automatic?: boolean }, deps: JudgeServiceDeps): void {
  const asked = new Set<string>();
  for (const { row, kept } of judgementKindOrder(deps).routable) {
    if (!kept) {
      return;
    }
    const target = splitRef(row.key);
    // An ignored model on a provider at rest reads as the provider's: it is never the one to ask.
    if (kept.drop !== "provider_unavailable" || asked.has(target.provider) || servesNothing(target, deps)) {
      continue;
    }
    asked.add(target.provider);
    deps.recheckBilling?.(target, () => accountUse(target, params, deps), deps);
  }
}

/** Rechecks the provider a caller's pin names, when the pin did not reach it. */
function recheckPinned(
  pinned: string,
  reached: JudgementTarget | undefined,
  params: { model?: string; automatic?: boolean },
  deps: JudgeServiceDeps,
): void {
  const wanted = pinned.includes("/") ? splitRef(pinned) : { provider: "", model: pinned };
  const row = [...deps.chain(), ...(deps.optIns?.() ?? [])]
    .map(splitRef)
    .find((each) => (wanted.provider ? each.provider === wanted.provider : each.model === wanted.model));
  if (!row || row.provider === reached?.provider) {
    return;
  }
  const target = { provider: row.provider, model: wanted.model };
  if (!servesNothing(target, deps)) {
    deps.recheckBilling?.(target, () => accountUse(target, params, deps), deps);
  }
}

/** Whether a model id is one the catalogue lists as an opt-in, usable or not. */
function isOptInModel(model: string, deps: JudgeServiceDeps): boolean {
  return (deps.optIns?.() ?? []).some((ref) => splitRef(ref).model === model);
}

/** The opt-in models whose provider the judge can use right now. */
function usableOptIns(deps: JudgeServiceDeps): JudgementTarget[] {
  return (deps.optIns?.() ?? []).map(splitRef).filter((target) => blockedBy(target.provider, deps) === undefined);
}

/**
 * The refusal when a call's pin names something the judge cannot use while other
 * models are usable: the caller's to fix, so it is not "not connected" (which the
 * tool turns into "use your own reasoning" and hides). Undefined when nothing is
 * usable at all, or the call pinned nothing.
 */
function pinNotUsable(pin: string | undefined, deps: JudgeServiceDeps): JudgementError | undefined {
  const wanted = pin?.trim();
  if (!wanted) {
    return undefined;
  }
  // A pin on a model the operator turned off for decisions is refused with the way back on, `provider/model` or a bare
  // id alike. Asked only when the pin reached nothing, so a bare id another provider serves never lands here.
  const lowered = wanted.toLowerCase();
  const offKey = (deps.kindLists?.().off ?? []).find((key) =>
    lowered.includes("/") ? key.toLowerCase() === lowered : splitRef(key).model.toLowerCase() === lowered,
  );
  if (offKey) {
    return new JudgementError("invalid_request", turnedOffRefusal("judgement", offKey));
  }
  // A model can be in both lists (the chain's fallback row for a provider is also one of its opt-ins): name it once.
  const usable = [
    ...new Set(
      [...usableTargets(deps), ...usableOptIns(deps)]
        .filter((target) => !servesNothing(target, deps))
        .map((target) => `${target.provider}/${target.model}`),
    ),
  ];
  if (usable.length === 0) {
    return undefined;
  }
  // A pin whose account is refused for this turn by its own switch says why, in the seam's sentence: worded for the
  // turn, so an outsider is told the reason only, never the account, its key or where to turn it on (T-1207).
  const why = pinTurnRefusal(wanted, deps);
  return new JudgementError(
    "invalid_request",
    `the judge cannot use "${wanted}" here.${why ? ` ${why}` : ""} Usable now: ${usable.join(", ")}`,
  );
}

/**
 * The seam's sentence for a pin refused for this turn by its account's own switch: the pin's own provider for
 * `provider/model`, else the provider of a chain or opt-in row with the bare id. Undefined when the pin failed for any
 * other reason.
 */
function pinTurnRefusal(wanted: string, deps: JudgeServiceDeps): string | undefined {
  const providers = wanted.includes("/")
    ? [splitRef(wanted).provider]
    : [...deps.chain(), ...(deps.optIns?.() ?? [])]
        .map(splitRef)
        .filter((row) => row.model === wanted)
        .map((row) => row.provider);
  for (const provider of new Set(providers)) {
    const account = deps.account?.(provider);
    if (account && !account.usable && account.reason === "accounts-refused-for-turn") {
      return account.message;
    }
  }
  return undefined;
}

/**
 * The refusal when nothing can answer: which provider is blocked and why,
 * past "not connected", and the operator's choice when it names one.
 */
function notUsableMessage(deps: JudgeServiceDeps): string {
  // A decisions endpoint has a ref per model in the chain: name each provider once.
  const providers = [...new Set(deps.chain().map((ref) => splitRef(ref).provider))];
  const reasons = providers
    .map((provider) => ({ provider, why: blockedBy(provider, deps) }))
    .filter((entry) => entry.why !== undefined && entry.why !== "is not connected" && entry.why !== "has no adapter")
    .map((entry) => `${entry.provider} ${entry.why}`);
  // A model the operator ignored or kept in the Not routable list on a provider that could serve it.
  const keptOut = judgementKindOrder(deps)
    .passedOver.filter((entry) => entry.drop !== "provider_unavailable")
    .map((entry) => `${entry.row.key} (${describeKindDrop(entry)})`);
  return reasons.length > 0 || keptOut.length > 0
    ? `no decision model provider can be used: ${[...reasons, ...(keptOut.length > 0 ? [`the Decisions lists keep out ${keptOut.join(", ")}`] : [])].join("; ")}`
    : "no decision model provider is connected";
}

/** A model's budget from its catalogue row's limits (budget.ts). */
function catalogueBudget(provider: string, model: string): JudgeBudget {
  return judgeBudgetFor(curatedJudgementLimits(provider, model));
}

function splitRef(ref: string): JudgementTarget {
  const slash = ref.indexOf("/");
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/**
 * The decision models that would answer right now, in the order the judge
 * tries them; empty when none can. Cheap (no network), so callers may ask it
 * to decide what to say.
 *
 * The first: the call's own pin, which has no fallback; else the Decision
 * Models routable list's first row that can serve (`judgementKindOrder`: the
 * operator's placement, then the catalogue's order). A row whose provider is
 * not connected, is switched off, has no account that can serve or no adapter,
 * or whose model is ignored or in the not-routable list, is passed over. An
 * unpinned call has the rest of the routable list behind it, to fall back on.
 *
 * A `limited` model is reached as a fallback row, and by a pin that names it
 * exactly or by the operator placing it. A bare-id pin that names one is never
 * handed to another vendor.
 */
export function judgementCandidates(
  params: { cfg?: PlayerOneConfig; agentDir?: string; model?: string; poolId?: string },
  deps: JudgeServiceDeps = productionDeps(withJudgePool(params)),
): JudgementTarget[] {
  const pinned = params.model?.trim();
  if (!pinned) {
    const order = judgementKindOrder(deps);
    logKindRouteDecision("judgement", order);
    return order.candidates.map((candidate) => splitRef(candidate.key));
  }
  const usable = usableTargets(deps);
  // Looked up only when a pin needs it.
  let optInCache: JudgementTarget[] | undefined;
  const optIn = () => (optInCache ??= usableOptIns(deps));
  // A caller may pin `provider/model` or a bare model id. The pin must name a
  // connected provider; the model id itself is the vendor's to accept or
  // refuse, so a newer pinned version works before the catalogue lists it.
  // A `limited` model must be named exactly. A pin has no fallback.
  const wanted = pinned.includes("/") ? splitRef(pinned) : { provider: "", model: pinned };
  const host = wanted.provider
    ? usable.find((target) => target.provider === wanted.provider)
    : (usable.find((target) => target.model === wanted.model) ??
      optIn().find((target) => target.model === wanted.model) ??
      // A bare id that names a `limited` model is never handed to another vendor, even when that model is unusable.
      (isOptInModel(wanted.model, deps) ? undefined : usable[0]));
  // The pinned model itself is what the ignore and the kind's off switch are checked against: off for a pin as for
  // the lists.
  const named = host ? { provider: host.provider, model: wanted.model } : undefined;
  if (named) {
    return servesNothing(named, deps) ? [] : [named];
  }
  const exact = wanted.provider
    ? optIn().find((target) => target.provider === wanted.provider && target.model === wanted.model)
    : undefined;
  return exact && !servesNothing(exact, deps) ? [exact] : [];
}

/**
 * Which decision model would answer first right now, or null when none can (judgementCandidates). A lookup, which asks
 * no model anything, unless `forCall`: the caller has a decision to make now, in its own turn and pool, and takes a chat
 * model when this answers null, so the billing rests passed over are rechecked here as `judge()` does for its own calls.
 */
export function resolveJudgementTarget(
  params: { cfg?: PlayerOneConfig; agentDir?: string; model?: string; poolId?: string; forCall?: true },
  deps: JudgeServiceDeps = productionDeps(withJudgePool(params)),
): JudgementTarget | null {
  const target = judgementCandidates(params, deps)[0];
  if (params.forCall) {
    recheckForCall(params, target, deps);
  }
  return target ?? null;
}

/** Failures the next model in the chain may not have: a key, an account, an outage, an unreadable answer. */
const FALLS_BACK: ReadonlySet<string> = new Set(["auth", "account", "transient", "bad_response", "not_connected"]);

/**
 * Opt in to a chat model when no decision model can answer (chat-fallback.runtime.ts):
 * the calling agent and turn, and the helper job the call is, by its routing
 * scope, so an operator rule for that scope picks the chat model. Off unless a
 * caller sets it: Auto, search ranking and browser locate never do.
 */
export interface JudgeChatFallback {
  context: HelperModelContext;
  job: { scope: string; label: string };
}

/**
 * Pre-resolved pinned decision target, adapter, and provider transport shared
 * across parallel parts of a single batch (e.g. hydrated context_search
 * groups), bound to the caller's turn-use context so routing and
 * provider-access resolution happen once instead of once per part.
 */
export type PreparedJudgeTarget = {
  readonly pin: string;
  readonly automatic: boolean;
  readonly poolId?: string;
  readonly turn: TurnUseContext;
  readonly target: JudgementTarget;
  readonly profileId?: string;
  readonly adapter: JudgementAdapter;
  readonly transport: {
    apiKey: string; // secret-scan-ok: resolved runtime credential
    baseUrl?: string;
    model: string;
    fetchFn?: typeof fetch;
  };
  readonly family: string;
  readonly budget: JudgeBudget;
  readonly deps: Pick<JudgeServiceDeps, "sleep" | "now" | "dispatchModelId" | "recordFailure">;
};

export type JudgeParams = {
  state: JudgementState;
  questions: JudgementQuestions;
  /** `provider/model` or a bare model id. Omit to take the catalogue's lead. */
  model?: string;
  /**
   * The pinned `model` is the Decision Models list's own pick, not the caller's (a helper job's judgement step,
   * `resolveJudgementTarget`): its account is chosen as the list's, so a key kept out of decisions never serves it.
   */
  automatic?: boolean;
  cfg?: PlayerOneConfig;
  agentDir?: string;
  /** Optional active Account Pool id fencing decision-model selection, credentials, and failover. */
  poolId?: string;
  deadlineMs?: number;
  signal?: AbortSignal;
  /** Ask a chat model when no decision model can (an unpinned call only). */
  chatFallback?: JudgeChatFallback;
  /**
   * How a request too large for one call comes back together (split.ts):
   * by a final round between the slices' choices (the default), or merged
   * with no further call.
   */
  split?: JudgeSplitMode;
  /**
   * `false`: make the one attempt and no more, so a failure is the provider's
   * own answer and not a retry's (the Test button on Decision Models, probe.ts).
   * Absent: a transient failure is retried inside the deadline.
   */
  retries?: false;
  /**
   * Pre-resolved target and provider transport from `prepareJudgeTarget`, so
   * parallel batch callers do not repeat routing and credential resolution per part.
   */
  prepared?: PreparedJudgeTarget;
};

/**
 * Resolve a pinned decision model target, adapter, and provider access once
 * ahead of a batch of parallel `judge()` calls. Applies the exact same routing,
 * account-use, turn-context, and credential rules as a pinned `judge()` call.
 * Only pinned calls (`model: string`) may be pre-resolved because unpinned
 * calls fall back across the decision chain on wire failures.
 */
export async function prepareJudgeTarget(
  called: Pick<JudgeParams, "automatic" | "cfg" | "agentDir" | "poolId"> & { model: string },
  deps?: JudgeServiceDeps,
): Promise<PreparedJudgeTarget> {
  const params = withJudgePool(called);
  if (!params.model.trim()) {
    throw new JudgementError("invalid_request", "prepareJudgeTarget requires a pinned model");
  }
  const setupStart = performance.now();
  const { resolvedDeps, candidates, emptyError } = withAuthProfileStoreReadScope(() => {
    const resolved = deps ?? productionDeps(params);
    const found = judgementCandidates(params, resolved);
    recheckForCall(params, found[0], resolved);
    const err =
      found.length === 0
        ? (pinNotUsable(params.model, resolved) ?? new JudgementError("not_connected", notUsableMessage(resolved)))
        : undefined;
    return { resolvedDeps: resolved, candidates: found, emptyError: err };
  });
  recordJudgeSetup(setupStart);
  if (emptyError) {
    throw emptyError;
  }
  return await resolveTargetTransport(candidates[0], params, resolvedDeps);
}

function normalizeJudgePoolId(poolId: string | undefined): string {
  return poolId?.trim().toLowerCase() || DEFAULT_ACCOUNT_POOL_ID;
}

function canReusePreparedTarget(
  prepared: PreparedJudgeTarget,
  params: Pick<JudgeParams, "model" | "automatic" | "poolId">,
): boolean {
  const pin = params.model?.trim();
  if (!pin || pin !== prepared.pin) {
    return false;
  }
  if (Boolean(params.automatic) && !prepared.automatic) {
    return false;
  }
  // A target prepared on one pool's account never serves a call that pays from another. Both sides are the one pool
  // answer (`withJudgePool`): the turn's, else the caller's.
  if (normalizeJudgePoolId(params.poolId) !== normalizeJudgePoolId(prepared.poolId)) {
    return false;
  }
  const current = effectiveTurnUseContext(undefined);
  return (!current.outside || prepared.turn.outside) && (!current.unattended || prepared.turn.unattended);
}

export async function judge(called: JudgeParams, deps?: JudgeServiceDeps): Promise<JudgementResult> {
  const params = withJudgePool(called);
  const nowFn = deps?.now ?? params.prepared?.deps.now ?? Date.now;
  const started = nowFn();
  try {
    return await judgeWithDecisionModels(params, deps);
  } catch (error) {
    // Only an unpinned call that opted in, and only when no decision model
    // could answer: a request the caller got wrong is never sent elsewhere.
    if (
      !params.chatFallback ||
      params.model?.trim() ||
      params.signal?.aborted ||
      !(error instanceof JudgementError) ||
      !FALLS_BACK.has(error.kind)
    ) {
      throw error;
    }
    const { judgeWithChatModel } = await import("./chat-fallback.runtime.js");
    return judgeWithChatModel(
      {
        state: params.state,
        questions: params.questions,
        chatFallback: params.chatFallback,
        ...(params.deadlineMs !== undefined ? { deadlineMs: params.deadlineMs } : {}),
        spentMs: nowFn() - started,
      },
      error,
    );
  }
}

async function runDecisionFallbackChain(
  targets: readonly JudgementTarget[],
  params: JudgeParams,
  deps: JudgeServiceDeps,
  clock: { started: number; deadline: number },
  initialError?: unknown,
): Promise<JudgementResult> {
  let lastError: unknown = initialError;
  const { prepared: _prepared, ...unprepared } = params;
  for (const [index, target] of targets.entries()) {
    const now = deps.now();
    if (now >= clock.deadline) {
      break;
    }
    // An equal share of what is left, so a model that hangs leaves the next ones their time.
    const share = Math.floor((clock.deadline - now) / (targets.length - index));
    try {
      return await judgeOn(target, { ...unprepared, model: undefined }, deps, {
        started: clock.started,
        deadline: now + share,
      });
    } catch (error) {
      lastError = error;
      if (params.signal?.aborted) {
        throw error;
      }
      if (!(error instanceof JudgementError) || !FALLS_BACK.has(error.kind)) {
        throw error;
      }
    }
  }
  if (lastError instanceof JudgementError) {
    throw lastError;
  }
  throw new JudgementError(
    "transient",
    `the judge call did not finish in time${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
  );
}

function remainingAutomaticCandidates(
  params: Pick<JudgeParams, "cfg" | "agentDir" | "poolId">,
  deps: JudgeServiceDeps,
  failedTarget: JudgementTarget,
): JudgementTarget[] {
  const excluded = modelKey(failedTarget.provider, failedTarget.model);
  return withAuthProfileStoreReadScope(() =>
    judgementCandidates(
      {
        cfg: params.cfg,
        agentDir: params.agentDir,
        ...(params.poolId ? { poolId: params.poolId } : {}),
      },
      deps,
    ),
  ).filter((candidate) => modelKey(candidate.provider, candidate.model) !== excluded);
}

async function judgeWithDecisionModels(params: JudgeParams, explicitDeps?: JudgeServiceDeps): Promise<JudgementResult> {
  const validateStart = performance.now();
  const problems = validateJudgementRequest(params.state, params.questions);
  if (problems.length > 0) {
    recordJudgeSetup(validateStart);
    throw new JudgementError("invalid_request", problems.join("; "));
  }
  if (params.prepared && canReusePreparedTarget(params.prepared, params)) {
    recordJudgeSetup(validateStart);
    const started = params.prepared.deps.now();
    const deadline = started + (params.deadlineMs ?? DEFAULT_DEADLINE_MS);
    try {
      return await judgeWithPrepared(params.prepared, params, { started, deadline });
    } catch (error) {
      // Automatic prepared targets (from the Decision Models list) fail over
      // across the rest of the connected decision-model chain on wire failures;
      // real caller pins (`automatic !== true`) never move.
      if (
        !params.prepared.automatic ||
        params.signal?.aborted ||
        !(error instanceof JudgementError) ||
        !FALLS_BACK.has(error.kind)
      ) {
        throw error;
      }
      const fallbackDeps = explicitDeps ?? productionDeps(params);
      const remaining = remainingAutomaticCandidates(params, fallbackDeps, params.prepared.target);
      if (remaining.length === 0) {
        throw error;
      }
      return await runDecisionFallbackChain(remaining, params, fallbackDeps, { started, deadline }, error);
    }
  }
  const { deps, candidates, emptyError } = withAuthProfileStoreReadScope(() => {
    const resolved = explicitDeps ?? productionDeps(params);
    const found = judgementCandidates(params, resolved);
    recheckForCall(params, found[0], resolved);
    const err =
      found.length === 0
        ? (pinNotUsable(params.model, resolved) ?? new JudgementError("not_connected", notUsableMessage(resolved)))
        : undefined;
    return { deps: resolved, candidates: found, emptyError: err };
  });
  recordJudgeSetup(validateStart);
  if (emptyError) {
    throw emptyError;
  }
  const started = deps.now();
  const deadline = started + (params.deadlineMs ?? DEFAULT_DEADLINE_MS);
  const pinned = Boolean(params.model?.trim());
  if (pinned) {
    const target = candidates[0];
    // Resolve transport first so policy refusals (e.g. kept-out accounts on an
    // automatic pick) reject immediately without pretending to be a wire failure.
    const prepared = await resolveTargetTransport(target, params, deps);
    try {
      return await judgeWithPrepared(prepared, params, { started, deadline });
    } catch (error) {
      if (
        !params.automatic ||
        params.signal?.aborted ||
        !(error instanceof JudgementError) ||
        !FALLS_BACK.has(error.kind)
      ) {
        throw error;
      }
      const remaining = remainingAutomaticCandidates(params, deps, target);
      if (remaining.length === 0) {
        throw error;
      }
      return await runDecisionFallbackChain(remaining, params, deps, { started, deadline }, error);
    }
  }
  return await runDecisionFallbackChain(candidates, params, deps, { started, deadline });
}

type JudgeRequestBody = { state: JudgementState; questions: JudgementQuestions };

async function resolveTargetTransport(
  target: JudgementTarget,
  params: { model?: string; automatic?: boolean; poolId?: string },
  deps: JudgeServiceDeps,
): Promise<PreparedJudgeTarget> {
  const setupStart = performance.now();
  const turn = effectiveTurnUseContext(undefined);
  const { adapter, use, account } = withAuthProfileStoreReadScope(() => {
    const foundAdapter = deps.adapters.find((candidate) => candidate.provider === target.provider);
    if (!foundAdapter) {
      return { adapter: undefined, use: undefined, account: undefined };
    }
    // The chosen account's key only: a switched-off account's key is never read, nor one kept out of decisions for a
    // model the list picked by itself.
    const resolvedUse = accountUse(target, params, deps);
    const resolvedAccount = deps.account?.(target.provider, resolvedUse);
    return { adapter: foundAdapter, use: resolvedUse, account: resolvedAccount };
  });
  recordJudgeSetup(setupStart);
  if (!adapter) {
    throw new JudgementError("not_connected", `no adapter for decision model provider ${target.provider}`);
  }
  if (account && !account.usable && account.reason === "accounts-kept-out") {
    throw new JudgementError(
      "account",
      `every ${target.provider} account is kept out of decisions, so ${target.provider}/${target.model} is used only when named`,
    );
  }
  const profileId = account?.usable ? account.profileId : undefined;
  let resolvedProfileId = profileId;
  let apiKey: string | undefined;
  let accessBaseUrl: string | undefined;
  let accessWireModelId: string | undefined;
  let accessFetch: typeof fetch | undefined;
  if (deps.resolveAccess) {
    const access = await deps.resolveAccess(target.provider, profileId, use);
    if (access.ok) {
      apiKey = access.apiKey; // secret-scan-ok: resolved runtime credential
      accessBaseUrl = access.baseUrl;
      accessWireModelId = access.wireModelId;
      accessFetch = access.fetch;
      resolvedProfileId = access.profileId ?? resolvedProfileId;
    }
  } else {
    apiKey = await deps.resolveApiKey(target.provider, profileId, use);
  }
  if (!apiKey) {
    // An account refused for this turn is named, and the chain moves on as for a missing key (T-1207).
    if (account && !account.usable && account.reason === "accounts-refused-for-turn") {
      throw new JudgementError("account", account.message);
    }
    throw new JudgementError("not_connected", `no usable credential for ${target.provider}`);
  }
  const postStart = performance.now();
  const transport = {
    apiKey, // secret-scan-ok: resolved runtime credential
    baseUrl: accessBaseUrl ?? deps.resolveBaseUrl(target.provider),
    model: accessWireModelId ?? target.model,
    fetchFn: accessFetch ?? deps.fetchFn,
  };
  const family = (deps.tokenizerFamily ?? curatedTokenizerFamily)(target.provider, target.model);
  const budget = (deps.budget ?? catalogueBudget)(target.provider, target.model);
  recordJudgeSetup(postStart);
  const normalizedPoolId = params.poolId?.trim().toLowerCase() || undefined;
  return {
    pin: params.model?.trim() ?? modelKey(target.provider, target.model),
    automatic: Boolean(params.automatic),
    ...(normalizedPoolId ? { poolId: normalizedPoolId } : {}),
    turn,
    target,
    ...(resolvedProfileId ? { profileId: resolvedProfileId } : {}),
    adapter,
    transport,
    family,
    budget,
    deps: {
      sleep: deps.sleep,
      now: deps.now,
      ...(deps.dispatchModelId ? { dispatchModelId: deps.dispatchModelId } : {}),
      ...(deps.recordFailure ? { recordFailure: deps.recordFailure } : {}),
    },
  };
}

/**
 * One target's answer: one call when the request fits the target's limits,
 * else the split's parts side by side, put back together (split.ts). A part
 * that fails costs only what it held; a question no part answered fails the
 * whole call, so the next decision model can try.
 */
async function judgeOn(
  target: JudgementTarget,
  params: JudgeRequestBody & {
    signal?: AbortSignal;
    split?: JudgeSplitMode;
    retries?: false;
    model?: string;
    automatic?: boolean;
    poolId?: string;
  },
  deps: JudgeServiceDeps,
  clock: { started: number; deadline: number },
): Promise<JudgementResult> {
  const adapter = deps.adapters.find((candidate) => candidate.provider === target.provider);
  if (!adapter) {
    throw new JudgementError("not_connected", `no adapter for decision model provider ${target.provider}`);
  }
  const unsupported = Object.entries(params.questions).filter(([, q]) => !adapter.supports.includes(q.type));
  if (unsupported.length > 0) {
    throw new JudgementError(
      "invalid_request",
      `${target.provider} cannot answer ${unsupported.map(([id, q]) => `${id} (${q.type})`).join(", ")}; it supports ${adapter.supports.join(", ")}`,
    );
  }
  const prepared = await resolveTargetTransport(target, params, deps);
  return await judgeWithPrepared(prepared, params, clock);
}

async function judgeWithPrepared(
  prepared: PreparedJudgeTarget,
  params: JudgeRequestBody & {
    signal?: AbortSignal;
    split?: JudgeSplitMode;
    retries?: false;
  },
  clock: { started: number; deadline: number },
): Promise<JudgementResult> {
  const { target, adapter, transport, family, budget, deps } = prepared;
  const unsupported = Object.entries(params.questions).filter(([, q]) => !adapter.supports.includes(q.type));
  if (unsupported.length > 0) {
    throw new JudgementError(
      "invalid_request",
      `${target.provider} cannot answer ${unsupported.map(([id, q]) => `${id} (${q.type})`).join(", ")}; it supports ${adapter.supports.join(", ")}`,
    );
  }
  const ask = (request: JudgeRequestBody) =>
    askWithRetries(target, adapter, transport, request, params.signal, deps, clock, params.retries);
  const whole: JudgeRequestBody = { state: params.state, questions: params.questions };
  const splitStart = performance.now();
  const plan = planSplit(whole, (request) => fitsJudgeBudget(request, family, budget));
  recordJudgeSetup(splitStart);
  const recordWireFailure = async (error: unknown): Promise<void> => {
    if (params.signal?.aborted || !(error instanceof JudgementError) || !deps.recordFailure) {
      return;
    }
    await deps.recordFailure({ target, profileId: prepared.profileId, error }).catch(() => {
      // Failure bookkeeping is best-effort and must not mask the provider error.
    });
  };
  if (!plan) {
    let response: JudgementAdapterResponse;
    try {
      response = await ask(whole);
    } catch (error) {
      await recordWireFailure(error);
      throw error;
    }
    return {
      provider: target.provider,
      model: response.model,
      answers: response.answers,
      ...(response.usage ? { usage: response.usage } : {}),
      latencyMs: deps.now() - clock.started,
    };
  }
  const settled = await Promise.allSettled(plan.parts.map((part) => ask(part.request)));
  const partAnswers = settled.map((outcome) => (outcome.status === "fulfilled" ? outcome.value.answers : null));
  let answers = mergeSplit(plan, partAnswers);
  if (Object.keys(params.questions).some((id) => !answers[id])) {
    const failure = settled.find((outcome) => outcome.status === "rejected")?.reason;
    const err =
      failure instanceof JudgementError
        ? failure
        : new JudgementError("transient", "no part of the split request was answered");
    await recordWireFailure(err);
    throw err;
  }
  const responses = settled.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : []));
  if (params.split !== "merge") {
    const final = finalRoundRequest(whole, plan, partAnswers);
    if (final) {
      try {
        const response = await ask(final);
        responses.push(response);
        answers = { ...answers, ...response.answers };
      } catch {
        // The merged answers stand: a final round that fails changes nothing.
      }
    }
  }
  const counted = responses.filter((response) => response.usage);
  return {
    provider: target.provider,
    model: responses[0].model,
    answers,
    ...(counted.length > 0
      ? {
          usage: {
            inputTokens: counted.reduce((sum, response) => sum + (response.usage?.inputTokens ?? 0), 0), // secret-scan-ok: token counts, not a secret
            outputTokens: counted.reduce((sum, response) => sum + (response.usage?.outputTokens ?? 0), 0), // secret-scan-ok: token counts, not a secret
          },
        }
      : {}),
    latencyMs: deps.now() - clock.started,
    parts: { total: plan.parts.length, failed: settled.filter((outcome) => outcome.status === "rejected").length },
  };
}

/** One call to the target's adapter, with its retries inside the shared deadline. */
async function askWithRetries(
  target: JudgementTarget,
  adapter: JudgementAdapter,
  transport: { apiKey: string; baseUrl?: string; model: string; fetchFn?: typeof fetch },
  request: JudgeRequestBody,
  callerSignal: AbortSignal | undefined,
  deps: Pick<JudgeServiceDeps, "sleep" | "now" | "dispatchModelId">,
  clock: { started: number; deadline: number },
  retries?: false,
): Promise<JudgementAdapterResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const remaining = clock.deadline - deps.now();
    if (remaining <= 0) {
      break;
    }
    const timeout = AbortSignal.timeout(remaining);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
    try {
      return await adapter.judge({
        model: transport.model,
        apiKey: transport.apiKey,
        baseUrl: transport.baseUrl,
        state: request.state,
        questions: request.questions,
        signal,
        fetchFn: transport.fetchFn,
      });
    } catch (error) {
      lastError = error;
      if (callerSignal?.aborted) {
        throw error;
      }
      const retryable = retries !== false && error instanceof JudgementError && error.kind === "transient";
      const delay = RETRY_DELAYS_MS[attempt];
      if (!retryable || delay === undefined || deps.now() + delay >= clock.deadline) {
        break;
      }
      await deps.sleep(delay);
    }
  }
  if (lastError instanceof JudgementError) {
    throw lastError;
  }
  throw new JudgementError(
    "transient",
    `the judge call did not finish in time${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
  );
}
