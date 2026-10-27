import { selectAuthProfile } from "../agents/auth-profiles/select.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { getProvider } from "../agents/providers/store.js";
import { hasAuthForProvider } from "../agents/tools/model-config.helpers.js";
import { isOperatorDisableActive } from "../canon/availability.js";
import {
  validateJudgementRequest,
  type JudgementQuestions,
  type JudgementResult,
  type JudgementState,
} from "../canon/judgement-contract.js";
import { curatedDispatchModelId, curatedJudgementChain, curatedJudgementOptInRefs } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { openAiJudgementAdapter } from "./openai-adapter.js";
import { JudgementError, type JudgementAdapter } from "./types.js";
import { typeSafeJudgementAdapter } from "./typesafe-adapter.js";

/**
 * The judge service: one owner for "ask a judgement model", read by the `judge`
 * agent tool and (next) the Flowdown judge verb.
 *
 * It names no provider and no model. The catalogue's judgement chain says which
 * providers exist and which model each leads with; the first one that is
 * connected, not switched off by the operator, has an account that can serve
 * (the account rule chat dispatch uses: an account the operator switched off,
 * or one cooling down, never serves) and has an adapter wins, unless
 * a call pins a model or the operator chose one (`agents.defaults.
 * judgementModel`, Admin > Judgement Models). A second vendor is a
 * catalogue group plus one entry in ADAPTERS.
 *
 * A chat model that can also judge (OpenAI's gpt-6-luna, through its Decisions
 * API) is graded `judgement: "limited"` and is an OPT-IN: it is never taken
 * from the chain, so connecting its provider changes nothing, and it answers
 * only when a call pins it or the operator chose it. The default matters:
 * search ranking takes the connected judgement model before the chat pick, so
 * a default would move ranking for every tenant holding that provider's key.
 *
 * Every call carries an OVERALL deadline. TypeSafe's own SDK allows ten seconds
 * per attempt with two retries and no total budget, which is thirty seconds a
 * flow step or an agent turn cannot afford; here the deadline bounds the
 * retries, not the other way round.
 */

const ADAPTERS: readonly JudgementAdapter[] = [typeSafeJudgementAdapter, openAiJudgementAdapter];

/** The catalogue providers the judge can call: the ones with an adapter here. */
export function judgementAdapterProviders(): string[] {
  return ADAPTERS.map((adapter) => adapter.provider);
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
 * so the Judgement Models page and the judge agree.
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
}

function productionDeps(params: { cfg?: PlayerOneConfig; agentDir?: string }): JudgeServiceDeps {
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
    chain: curatedJudgementChain,
    optIns: curatedJudgementOptInRefs,
    adapters: ADAPTERS,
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
  const usable = [...usableTargets(deps), ...usableOptIns(deps)].map((target) => `${target.provider}/${target.model}`);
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
    ? `no judgement provider can be used: ${reasons.join("; ")}${setting}`
    : `no judgement provider is connected${setting}`;
}

function keepModel(_provider: string, model: string): string {
  return model;
}

function splitRef(ref: string): JudgementTarget {
  const slash = ref.indexOf("/");
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/**
 * Which judgement model would answer right now, or null when none can. Cheap
 * (no network), so callers may ask it to decide what to say.
 *
 * The order: the call's own pin; else the operator's choice
 * (`agents.defaults.judgementModel`) when its provider is usable here; else
 * the catalogue chain's first usable provider with its leading model. A choice
 * on a provider that is not connected, switched off, has no account that can
 * serve or has no adapter falls to the chain, as if nothing were chosen.
 *
 * An opt-in model (see the top of this file) is reached by a pin or a choice
 * that names it exactly, and by nothing else.
 */
export function resolveJudgementTarget(
  params: { cfg?: PlayerOneConfig; agentDir?: string; model?: string },
  deps: JudgeServiceDeps = productionDeps(params),
): JudgementTarget | null {
  const usable = usableTargets(deps);
  // Looked up only when a pin or a choice needs it: the default path never does.
  let optInCache: JudgementTarget[] | undefined;
  const optIn = () => (optInCache ??= usableOptIns(deps));
  const pinned = params.model?.trim();
  if (!pinned) {
    const chosen = params.cfg?.agents?.defaults?.judgementModel?.trim();
    const choice = chosen?.includes("/") ? splitRef(chosen) : undefined;
    const host = choice ? usable.find((target) => target.provider === choice.provider) : undefined;
    if (host && choice?.model) {
      return { provider: host.provider, model: (deps.dispatchModelId ?? keepModel)(host.provider, choice.model) };
    }
    const chosenOptIn = choice
      ? optIn().find(
          (target) =>
            target.provider === choice.provider &&
            target.model === (deps.dispatchModelId ?? keepModel)(choice.provider, choice.model),
        )
      : undefined;
    return chosenOptIn ?? usable[0] ?? null;
  }
  // A caller may pin `provider/model` or a bare model id. The pin must name a
  // connected provider; the model id itself is the vendor's to accept or
  // refuse, so a newer pinned version works before the catalogue lists it.
  // An opt-in model must be named exactly.
  const wanted = pinned.includes("/") ? splitRef(pinned) : { provider: "", model: pinned };
  const host = wanted.provider
    ? usable.find((target) => target.provider === wanted.provider)
    : (usable.find((target) => target.model === wanted.model) ??
      optIn().find((target) => target.model === wanted.model) ??
      // A bare id that names an opt-in model is never handed to another vendor, even when that model is unusable.
      (isOptInModel(wanted.model, deps) ? undefined : usable[0]));
  if (host) {
    return { provider: host.provider, model: wanted.model };
  }
  return wanted.provider
    ? (optIn().find((target) => target.provider === wanted.provider && target.model === wanted.model) ?? null)
    : null;
}

export async function judge(
  params: {
    state: JudgementState;
    questions: JudgementQuestions;
    /** `provider/model` or a bare model id. Omit to take the catalogue's lead. */
    model?: string;
    cfg?: PlayerOneConfig;
    agentDir?: string;
    deadlineMs?: number;
    signal?: AbortSignal;
  },
  deps: JudgeServiceDeps = productionDeps(params),
): Promise<JudgementResult> {
  const problems = validateJudgementRequest(params.state, params.questions);
  if (problems.length > 0) {
    throw new JudgementError("invalid_request", problems.join("; "));
  }
  const target = resolveJudgementTarget(params, deps);
  if (!target) {
    throw pinNotUsable(params.model, deps) ?? new JudgementError("not_connected", notUsableMessage(params, deps));
  }
  const adapter = deps.adapters.find((candidate) => candidate.provider === target.provider);
  if (!adapter) {
    throw new JudgementError("not_connected", `no adapter for judgement provider ${target.provider}`);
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

  const started = deps.now();
  const deadline = started + (params.deadlineMs ?? DEFAULT_DEADLINE_MS);
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    const remaining = deadline - deps.now();
    if (remaining <= 0) {
      break;
    }
    const timeout = AbortSignal.timeout(remaining);
    const signal = params.signal ? AbortSignal.any([params.signal, timeout]) : timeout;
    try {
      const response = await adapter.judge({
        model: target.model,
        apiKey,
        baseUrl: deps.resolveBaseUrl(target.provider),
        state: params.state,
        questions: params.questions,
        signal,
        fetchFn: deps.fetchFn,
      });
      return {
        provider: target.provider,
        model: response.model,
        answers: response.answers,
        ...(response.usage ? { usage: response.usage } : {}),
        latencyMs: deps.now() - started,
      };
    } catch (error) {
      lastError = error;
      if (params.signal?.aborted) {
        throw error;
      }
      const retryable = error instanceof JudgementError && error.kind === "transient";
      const delay = RETRY_DELAYS_MS[attempt];
      if (!retryable || delay === undefined || deps.now() + delay >= deadline) {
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
    `the judgement call did not finish in time${lastError instanceof Error ? `: ${lastError.message}` : ""}`,
  );
}
