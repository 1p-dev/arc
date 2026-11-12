import { selectAuthProfile } from "../agents/auth-profiles/select.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { getProvider } from "../agents/providers/store.js";
import type { HelperModelContext } from "../agents/routing/helper-model.runtime.js";
import { hasAuthForProvider } from "../agents/tools/model-config.helpers.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import {
  validateJudgementRequest,
  type JudgementQuestions,
  type JudgementResult,
  type JudgementState,
} from "../canon/judgement-contract.js";
import { curatedDispatchModelId, curatedTokenizerFamily } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { fitsJudgeBudget, type JudgeBudget, judgeBudgetFor } from "./budget.js";
import { judgementAdapters, judgementChain, judgementOptInRefs, judgementProviderIds } from "./judgement-providers.js";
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
 * or one cooling down, never serves) and has an adapter wins, unless
 * a call pins a model or the operator chose one (`agents.defaults.
 * judgementModel`, Admin > Decision Models). Which providers and adapters
 * exist is judge/judgement-providers.ts: the catalogue's, then the decisions
 * endpoints connected here.
 *
 * A model graded `judgement: "limited"` (OpenAI's gpt-6-luna through its
 * Decisions API, a gateway's decision models) is a FALLBACK: the chain takes it
 * after the `native` rows and the decisions endpoints, so the system judges
 * whenever it has access to any decision model (operator, 2026-11-08). Search
 * ranking takes the connected decision model before the chat pick, so an
 * OpenAI key alone now ranks search through the Decisions API.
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

const DEFAULT_DEADLINE_MS = 20_000;
const RETRY_DELAYS_MS = [300, 900] as const;

export interface JudgementTarget {
  provider: string;
  model: string;
}

/**
 * Whether a provider's stored accounts can serve a call, and which one would.
 * `accounts-off`: every account is switched off by the operator;
 * `accounts-unavailable`: none can serve for another reason (cooling down,
 * failed). A provider with no stored account is usable here: its key comes
 * from the environment or the config, which `isConnected` vouches for.
 */
export type JudgementAccount =
  | { usable: true; profileId?: string }
  | { usable: false; reason: "accounts-off" | "accounts-unavailable" };

/**
 * The account a judgement call on `provider` would use, by the one rule chat
 * dispatch uses: `selectAuthProfile` over the canon availability verdict, so
 * an account the operator switched off (for a while or for good) is never
 * chosen and its key is never read. Used by the judge and by models.purposes,
 * so the Decision Models page and the judge agree.
 */
export function judgementAccountFor(
  provider: string,
  params: { cfg?: PlayerOneConfig; agentDir?: string },
): JudgementAccount {
  let store: ReturnType<typeof ensureAuthProfileStore>;
  try {
    store = ensureAuthProfileStore(params.agentDir, { allowKeychainPrompt: false });
  } catch {
    // No store to read: nothing is known against the provider's accounts.
    return { usable: true };
  }
  const now = Date.now();
  const selection = selectAuthProfile({ cfg: params.cfg, store, provider, now });
  if (selection.order.length === 0) {
    return { usable: true };
  }
  if (selection.profileId && !selection.allInCooldown) {
    return { usable: true, profileId: selection.profileId };
  }
  const everyOff = selection.order.every((profileId) =>
    isOperatorDisableActive(store.operatorDisabled?.[profileId], now),
  );
  return { usable: false, reason: everyOff ? "accounts-off" : "accounts-unavailable" };
}

/** Seams a test replaces; production uses the real catalogue, auth and store. */
export interface JudgeServiceDeps {
  chain: () => string[];
  /** The `provider/model` refs that can judge only when chosen or pinned (never from the chain). Absent: none. */
  optIns?: () => string[];
  adapters: readonly JudgementAdapter[];
  isConnected: (provider: string) => boolean;
  isSwitchedOff: (provider: string) => boolean;
  /** The account a call would use (judgementAccountFor). Absent: nothing is known against any account. */
  account?: (provider: string) => JudgementAccount;
  /** The provider's API key: `profileId`'s when an account was chosen, else the provider's own resolution. */
  resolveApiKey: (provider: string, profileId?: string) => Promise<string | undefined>;
  resolveBaseUrl: (provider: string) => string | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  fetchFn?: typeof fetch;
  /** The id to send for a configured `provider/model` (a superseded id runs as its successor). */
  dispatchModelId?: (provider: string, model: string) => string;
  /** A provider's limits for one call (budget.ts judgeBudgetFor); tests hand in small ones. */
  budget?: (provider: string) => JudgeBudget;
  /** The tokenizer family a request is counted in (the catalogue's for the model). */
  tokenizerFamily?: (provider: string, model: string) => string;
}

export function productionDeps(params: { cfg?: PlayerOneConfig; agentDir?: string }): JudgeServiceDeps {
  const readStore = (provider: string) => {
    try {
      return getProvider(provider);
    } catch {
      // The providers store is absent in some embedded and test contexts. No
      // row means no operator override: fall back to the registry's facts.
      return undefined;
    }
  };
  return {
    chain: () => judgementChain(),
    optIns: judgementOptInRefs,
    adapters: judgementAdapters(),
    isConnected: (provider) => hasAuthForProvider({ provider, agentDir: params.agentDir, cfg: params.cfg }),
    isSwitchedOff: (provider) => readStore(provider)?.enabled === false,
    account: (provider) => judgementAccountFor(provider, params),
    resolveApiKey: async (provider, profileId) =>
      (
        await resolveApiKeyForProvider({
          provider,
          cfg: params.cfg,
          agentDir: params.agentDir,
          apiKeyOnly: true,
          ...(profileId ? { profileId } : {}),
        })
      ).apiKey,
    resolveBaseUrl: (provider) => readStore(provider)?.baseUrl ?? getKnownProvider(provider)?.baseUrl,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    dispatchModelId: curatedDispatchModelId,
  };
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
    return account.reason === "accounts-off" ? "has every account switched off" : "has no account that can serve now";
  }
  return undefined;
}

function usableTargets(deps: JudgeServiceDeps): JudgementTarget[] {
  return deps
    .chain()
    .map(splitRef)
    .filter((target) => blockedBy(target.provider, deps) === undefined);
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
  // A model can be in both lists (the chain's fallback row for a provider is also one of its opt-ins): name it once.
  const usable = [
    ...new Set([...usableTargets(deps), ...usableOptIns(deps)].map((target) => `${target.provider}/${target.model}`)),
  ];
  return usable.length === 0
    ? undefined
    : new JudgementError("invalid_request", `the judge cannot use "${wanted}" here. Usable now: ${usable.join(", ")}`);
}

/**
 * The refusal when nothing can answer: which provider is blocked and why,
 * past "not connected", and the operator's choice when it names one.
 */
function notUsableMessage(params: { cfg?: PlayerOneConfig }, deps: JudgeServiceDeps): string {
  const reasons = deps
    .chain()
    .map(splitRef)
    .map((target) => ({ provider: target.provider, why: blockedBy(target.provider, deps) }))
    .filter((entry) => entry.why !== undefined && entry.why !== "is not connected" && entry.why !== "has no adapter")
    .map((entry) => `${entry.provider} ${entry.why}`);
  const chosen = params.cfg?.agents?.defaults?.judgementModel?.trim();
  const setting = chosen ? ` (agents.defaults.judgementModel names ${chosen})` : "";
  return reasons.length > 0
    ? `no decision model provider can be used: ${reasons.join("; ")}${setting}`
    : `no decision model provider is connected${setting}`;
}

function keepModel(_provider: string, model: string): string {
  return model;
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
 * The first: the call's own pin; else the operator's choice
 * (`agents.defaults.judgementModel`) when its provider is usable here; else
 * the chain's first usable provider with its leading model. A choice on a
 * provider that is not connected, switched off, has no account that can serve
 * or has no adapter falls to the chain, as if nothing were chosen. An unpinned
 * call then has the rest of the usable chain behind it, to fall back on.
 *
 * A `limited` model is reached by the chain as a fallback, and by a pin or a
 * choice that names it exactly. A bare-id pin that names one is never handed
 * to another vendor.
 */
export function judgementCandidates(
  params: { cfg?: PlayerOneConfig; agentDir?: string; model?: string },
  deps: JudgeServiceDeps = productionDeps(params),
): JudgementTarget[] {
  const usable = usableTargets(deps);
  // Looked up only when a pin or a choice needs it: the default path never does.
  let optInCache: JudgementTarget[] | undefined;
  const optIn = () => (optInCache ??= usableOptIns(deps));
  const pinned = params.model?.trim();
  if (!pinned) {
    const chosen = params.cfg?.agents?.defaults?.judgementModel?.trim();
    const choice = chosen?.includes("/") ? splitRef(chosen) : undefined;
    const host = choice ? usable.find((target) => target.provider === choice.provider) : undefined;
    const chosenTarget =
      host && choice?.model
        ? { provider: host.provider, model: (deps.dispatchModelId ?? keepModel)(host.provider, choice.model) }
        : choice
          ? optIn().find(
              (target) =>
                target.provider === choice.provider &&
                target.model === (deps.dispatchModelId ?? keepModel)(choice.provider, choice.model),
            )
          : undefined;
    if (!chosenTarget) {
      return usable;
    }
    const same = (target: JudgementTarget) =>
      target.provider === chosenTarget.provider && target.model === chosenTarget.model;
    return [chosenTarget, ...usable.filter((target) => !same(target))];
  }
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
  if (host) {
    return [{ provider: host.provider, model: wanted.model }];
  }
  const exact = wanted.provider
    ? optIn().find((target) => target.provider === wanted.provider && target.model === wanted.model)
    : undefined;
  return exact ? [exact] : [];
}

/** Which decision model would answer first right now, or null when none can (judgementCandidates). */
export function resolveJudgementTarget(
  params: { cfg?: PlayerOneConfig; agentDir?: string; model?: string },
  deps: JudgeServiceDeps = productionDeps(params),
): JudgementTarget | null {
  return judgementCandidates(params, deps)[0] ?? null;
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

export type JudgeParams = {
  state: JudgementState;
  questions: JudgementQuestions;
  /** `provider/model` or a bare model id. Omit to take the catalogue's lead. */
  model?: string;
  cfg?: PlayerOneConfig;
  agentDir?: string;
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
};

export async function judge(
  params: JudgeParams,
  deps: JudgeServiceDeps = productionDeps(params),
): Promise<JudgementResult> {
  const started = deps.now();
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
        spentMs: deps.now() - started,
      },
      error,
    );
  }
}

async function judgeWithDecisionModels(params: JudgeParams, deps: JudgeServiceDeps): Promise<JudgementResult> {
  const problems = validateJudgementRequest(params.state, params.questions);
  if (problems.length > 0) {
    throw new JudgementError("invalid_request", problems.join("; "));
  }
  const candidates = judgementCandidates(params, deps);
  if (candidates.length === 0) {
    throw pinNotUsable(params.model, deps) ?? new JudgementError("not_connected", notUsableMessage(params, deps));
  }
  const started = deps.now();
  const deadline = started + (params.deadlineMs ?? DEFAULT_DEADLINE_MS);
  let lastError: unknown;
  for (const [index, target] of candidates.entries()) {
    const now = deps.now();
    if (now >= deadline) {
      break;
    }
    // An equal share of what is left, so a model that hangs leaves the next ones their time.
    const share = Math.floor((deadline - now) / (candidates.length - index));
    try {
      return await judgeOn(target, params, deps, { started, deadline: now + share });
    } catch (error) {
      lastError = error;
      if (params.signal?.aborted) {
        throw error;
      }
      // Only an unpinned call falls back, and only on a failure the next model may not share.
      if (params.model?.trim() || !(error instanceof JudgementError) || !FALLS_BACK.has(error.kind)) {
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

type JudgeRequestBody = { state: JudgementState; questions: JudgementQuestions };

/**
 * One target's answer: one call when the request fits the target's limits,
 * else the split's parts side by side, put back together (split.ts). A part
 * that fails costs only what it held; a question no part answered fails the
 * whole call, so the next decision model can try.
 */
async function judgeOn(
  target: JudgementTarget,
  params: JudgeRequestBody & { signal?: AbortSignal; split?: JudgeSplitMode; retries?: false },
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
  // The chosen account's key only: a switched-off account's key is never read.
  const account = deps.account?.(target.provider);
  const apiKey = await deps.resolveApiKey(target.provider, account?.usable ? account.profileId : undefined);
  if (!apiKey) {
    throw new JudgementError("not_connected", `no usable credential for ${target.provider}`);
  }
  const ask = (request: JudgeRequestBody) =>
    askWithRetries(target, adapter, apiKey, request, params.signal, deps, clock, params.retries);
  const whole: JudgeRequestBody = { state: params.state, questions: params.questions };
  const family = (deps.tokenizerFamily ?? curatedTokenizerFamily)(target.provider, target.model);
  const budget = (deps.budget ?? judgeBudgetFor)(target.provider);
  const plan = planSplit(whole, (request) => fitsJudgeBudget(request, family, budget));
  if (!plan) {
    const response = await ask(whole);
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
    throw failure instanceof JudgementError
      ? failure
      : new JudgementError("transient", "no part of the split request was answered");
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
  apiKey: string,
  request: JudgeRequestBody,
  callerSignal: AbortSignal | undefined,
  deps: JudgeServiceDeps,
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
        model: target.model,
        apiKey,
        baseUrl: deps.resolveBaseUrl(target.provider),
        state: request.state,
        questions: request.questions,
        signal,
        fetchFn: deps.fetchFn,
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
