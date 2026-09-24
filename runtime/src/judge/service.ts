import { resolveApiKeyForProvider } from "../agents/model-auth.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { getProvider } from "../agents/providers/store.js";
import { hasAuthForProvider } from "../agents/tools/model-config.helpers.js";
import {
  validateJudgementRequest,
  type JudgementQuestions,
  type JudgementResult,
  type JudgementState,
} from "../canon/judgement-contract.js";
import { curatedDispatchModelId, curatedJudgementChain } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { JudgementError, type JudgementAdapter } from "./types.js";
import { typeSafeJudgementAdapter } from "./typesafe-adapter.js";

/**
 * The judge service: one owner for "ask a judgement model", read by the `judge`
 * agent tool and (next) the Flowdown judge verb.
 *
 * It names no provider and no model. The catalogue's judgement chain says which
 * providers exist and which model each leads with; the first one that is
 * connected, not switched off by the operator, and has an adapter wins, unless
 * a call pins a model or the operator chose one (`agents.defaults.
 * judgementModel`, Admin > Large Judgement Models). A second vendor is a
 * catalogue group plus one entry in ADAPTERS.
 *
 * Every call carries an OVERALL deadline. TypeSafe's own SDK allows ten seconds
 * per attempt with two retries and no total budget, which is thirty seconds a
 * flow step or an agent turn cannot afford; here the deadline bounds the
 * retries, not the other way round.
 */

const ADAPTERS: readonly JudgementAdapter[] = [typeSafeJudgementAdapter];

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

/** Seams a test replaces; production uses the real catalogue, auth and store. */
export interface JudgeServiceDeps {
  chain: () => string[];
  adapters: readonly JudgementAdapter[];
  isConnected: (provider: string) => boolean;
  isSwitchedOff: (provider: string) => boolean;
  resolveApiKey: (provider: string) => Promise<string | undefined>;
  resolveBaseUrl: (provider: string) => string | undefined;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  fetchFn?: typeof fetch;
  /** The id to send for a configured `provider/model` (a superseded id runs as its successor). */
  dispatchModelId?: (provider: string, model: string) => string;
}

function productionDeps(params: { cfg?: EasyConfig; agentDir?: string }): JudgeServiceDeps {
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
    adapters: ADAPTERS,
    isConnected: (provider) => hasAuthForProvider({ provider, agentDir: params.agentDir, cfg: params.cfg }),
    isSwitchedOff: (provider) => readStore(provider)?.enabled === false,
    resolveApiKey: async (provider) =>
      (await resolveApiKeyForProvider({ provider, cfg: params.cfg, agentDir: params.agentDir, apiKeyOnly: true }))
        .apiKey,
    resolveBaseUrl: (provider) => readStore(provider)?.baseUrl ?? getKnownProvider(provider)?.baseUrl,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    dispatchModelId: curatedDispatchModelId,
  };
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
 * on a provider that is not connected, switched off or has no adapter falls
 * to the chain, as if nothing were chosen.
 */
export function resolveJudgementTarget(
  params: { cfg?: EasyConfig; agentDir?: string; model?: string },
  deps: JudgeServiceDeps = productionDeps(params),
): JudgementTarget | null {
  const usable = deps
    .chain()
    .map(splitRef)
    .filter(
      (target) =>
        deps.adapters.some((adapter) => adapter.provider === target.provider) &&
        deps.isConnected(target.provider) &&
        !deps.isSwitchedOff(target.provider),
    );
  if (usable.length === 0) {
    return null;
  }
  const pinned = params.model?.trim();
  if (!pinned) {
    const chosen = params.cfg?.agents?.defaults?.judgementModel?.trim();
    const choice = chosen?.includes("/") ? splitRef(chosen) : undefined;
    const host = choice ? usable.find((target) => target.provider === choice.provider) : undefined;
    if (host && choice?.model) {
      return { provider: host.provider, model: (deps.dispatchModelId ?? keepModel)(host.provider, choice.model) };
    }
    return usable[0] ?? null;
  }
  // A caller may pin `provider/model` or a bare model id. The pin must name a
  // connected provider; the model id itself is the vendor's to accept or
  // refuse, so a newer pinned version works before the catalogue lists it.
  const wanted = pinned.includes("/") ? splitRef(pinned) : { provider: "", model: pinned };
  const host = wanted.provider
    ? usable.find((target) => target.provider === wanted.provider)
    : (usable.find((target) => target.model === wanted.model) ?? usable[0]);
  return host ? { provider: host.provider, model: wanted.model } : null;
}

export async function judge(
  params: {
    state: JudgementState;
    questions: JudgementQuestions;
    /** `provider/model` or a bare model id. Omit to take the catalogue's lead. */
    model?: string;
    cfg?: EasyConfig;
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
    throw new JudgementError("not_connected", "no judgement provider is connected");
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
  const apiKey = await deps.resolveApiKey(target.provider);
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
