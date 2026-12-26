import type { Api, Context, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { attemptProviderDispatch, type ProviderResultAssessment } from "../../canon/provider-result.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { prepareProviderRuntimeAuth } from "../../plugins/provider-runtime.js";
import { resolvePlayerOneCodingAgentDir } from "../agent-paths.js";
import { accountUsableInArc } from "../auth-profiles/account-use-refusal.js";
import { virtualProfileServesModel } from "../auth-profiles/order.js";
import { loadAuthProfileStoreForRuntime } from "../auth-profiles/store.js";
import { describeFailoverError } from "../failover-error.js";
import { getApiKeyForModel } from "../model-auth.js";
import { completeSimple } from "../pi-api-registry.js";
import type { FailoverReason } from "../pi-embedded-helpers/types.js";
import { resolveModelWithRegistry } from "../pi-embedded-runner/model.js";
import { mapThinkingLevel } from "../pi-embedded-runner/utils.js";
import { discoverAuthStorage, discoverModels } from "../pi-model-discovery.js";
import { prepareModelForSimpleCompletion } from "../simple-completion-transport.js";
import { OUTSIDE_ANY_TURN } from "../turn-use-scope.js";
import { resolveEffectiveEffortDefault } from "./delegated-effort.js";
import { applyProvidersOverlay } from "./overlay.js";
import { withStreamAuthProfileId } from "./served-model-capture.js";

const PROBE_PROMPT = "Reply with OK. Do not use tools.";

/** Lowest portable output allowance for provider diagnostic requests. */
export const MIN_PROVIDER_PROBE_OUTPUT_TOKENS = 16;

export type ProviderProbeStatus = "ok" | "auth" | "rate_limit" | "billing" | "timeout" | "format" | "unknown";

export type ProviderAccountProbeResult = {
  provider: string;
  model: string;
  profileId?: string;
  status: ProviderProbeStatus;
  reason?: FailoverReason;
  error?: string;
  latencyMs: number;
};

/** Backward-compatible CLI status bucket, alongside the exact router reason. */
export function mapFailoverReasonToProbeStatus(reason?: FailoverReason | null): ProviderProbeStatus {
  if (!reason) {
    return "unknown";
  }
  if (reason === "auth" || reason === "auth_permanent" || reason === "session_expired") {
    return "auth";
  }
  if (reason === "rate_limit" || reason === "overloaded") {
    return "rate_limit";
  }
  if (reason === "billing") {
    return "billing";
  }
  if (reason === "timeout") {
    return "timeout";
  }
  if (reason === "format") {
    return "format";
  }
  return "unknown";
}

/**
 * Google-only: when a probe carries no reasoning option, pi-ai's Google
 * adapter (streamSimple) defaults to `thinking: {enabled: false}`, and its
 * disabled-thinking fallback (getDisabledThinkingConfig) sends
 * `thinkingLevel: "MINIMAL"` for every id its regex reads as a Gemini 3 Flash
 * row -- including gemini-3.8-flash, whose API rejects MINIMAL ("Thinking
 * level MINIMAL is not supported for this model", live on mai). Supplying the
 * catalogue's own default effort instead routes the call through pi-ai's
 * clampThinkingLevel, which picks a level the model actually accepts.
 */
function resolveGoogleProbeReasoning(model: Model<Api>): ThinkingLevel | undefined {
  if (model.api !== "google-generative-ai" || !model.reasoning) {
    return undefined;
  }
  return mapThinkingLevel(
    resolveEffectiveEffortDefault({ provider: model.provider, modelId: model.id }) ?? "low",
  ) as ThinkingLevel;
}

/** Injectable seams so tests drive the probe without models on disk. */
export const accountProbeDeps = {
  /** Whether Arc may use this account at all (its "Use in Arc" switch): read before anything resolves or is sent. */
  usableInArc: (profileId: string): boolean => accountUsableInArc(loadAuthProfileStoreForRuntime(), profileId),
  /** Whether this account offers the model (a router account's own list): read before its credential resolves. */
  servesModel: (profileId: string, modelId: string): boolean =>
    virtualProfileServesModel(loadAuthProfileStoreForRuntime(), profileId, modelId),
  discoverAuthStorage,
  discoverModels,
  resolveModelWithRegistry,
  getApiKeyForModel,
  prepareProviderRuntimeAuth,
  prepareModelForSimpleCompletion,
  completeSimple,
};

/**
 * One direct, tool-free completion against exactly the selected account, and
 * the router's structured verdict for whatever happens.
 *
 * The Test contract is the operator's, verbatim: "if i click test i only want
 * to test that one account!" -- one account, one minimal call, cost
 * proportional to that. This used to run a FULL embedded agent turn (fresh
 * probe session, transcript file, the main agent's ~88KB system prompt, the
 * runner's retry ladder) to ask a model to say OK; #500 measured 4.7-6.8s
 * solo and 21-49s under a burst for what the wire answers in under 100ms.
 * Now: resolve the model row, resolve the PINNED credential (`profileId` takes
 * the exact-profile branch -- no ordering, no cooldown consultation, no
 * rotation), and make one `completeSimple` call through the canon dispatch
 * seam, which supplies the single classification, the one structured log line,
 * and fault-injection drills for free (phase "probe").
 *
 * What this deliberately does NOT do: register an agent-run lifecycle (a Test
 * click is not an agent run), write any session or transcript file, apply any
 * system prompt or skills, or retry (`maxRetries: 0` -- a probe reports what
 * happened; retrying would report what eventually happened instead).
 *
 * The #480 forced-refresh of a store-expired OAuth credential stays with the
 * caller (`provider-health.ts` pre-refreshes before probing); the reactive
 * refresh inside credential resolution applies here unchanged.
 */
export async function probeProviderAccount(params: {
  config: PlayerOneConfig;
  provider: string;
  model: string;
  profileId?: string;
  timeoutMs: number;
  maxTokens: number;
}): Promise<ProviderAccountProbeResult> {
  const maxTokens = Number.isFinite(params.maxTokens) // secret-scan-ok -- numeric output budget
    ? Math.max(MIN_PROVIDER_PROBE_OUTPUT_TOKENS, Math.floor(params.maxTokens))
    : MIN_PROVIDER_PROBE_OUTPUT_TOKENS;

  const startedAt = Date.now();
  let reportedModel = `${params.provider}/${params.model}`;
  const buildResult = (
    status: ProviderProbeStatus,
    reason?: FailoverReason,
    error?: string,
  ): ProviderAccountProbeResult => ({
    provider: params.provider,
    model: reportedModel,
    profileId: params.profileId,
    status,
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {}),
    latencyMs: Date.now() - startedAt,
  });
  const buildFailure = (error: unknown, forcedReason?: FailoverReason): ProviderAccountProbeResult => {
    const described = describeFailoverError(error);
    const reason = forcedReason ?? described.reason ?? "unknown";
    return buildResult(
      mapFailoverReasonToProbeStatus(reason),
      reason,
      redactSensitiveText(described.message, { mode: "tools" }),
    );
  };

  // An account off in Arc is never tested: a test is a real call to its vendor with its sign-in (Use in Arc 03 row 6).
  // Checked first, before its credential resolves, so nothing about the account leaves Arc.
  if (params.profileId && !accountProbeDeps.usableInArc(params.profileId)) {
    return buildResult(
      "unknown",
      "no_usable_account",
      `${params.profileId} is not used in Arc. Turn on Use in Arc to test it.`,
    );
  }

  const signal = AbortSignal.timeout(params.timeoutMs);
  let assessment: ProviderResultAssessment | undefined;
  try {
    const agentDir = resolvePlayerOneCodingAgentDir();
    // Apply the live providers-store overlay synchronously so Test sees a
    // connected or moved provider's current address even when models.json on
    // disk has not been rebuilt yet (no multi-second ensurePlayerOneModelsJson).
    const cfg = applyProvidersOverlay(params.config);
    // Deliberately NO ensurePlayerOneModelsJson here: the probe RPC only runs
    // inside a live runtime whose boot already ensured models.json, and the
    // ensure step is the probe path's biggest residual sync cost -- measured
    // 9.5s cold, and a full replan whenever its fingerprint (which includes
    // the auth store's mtime) goes stale. A missing file degrades to an
    // honest model_not_found below instead of a multi-second Test click.
    const modelRegistry = await accountProbeDeps.discoverModels(
      accountProbeDeps.discoverAuthStorage(agentDir),
      agentDir,
    );
    const model = accountProbeDeps.resolveModelWithRegistry({
      provider: params.provider,
      modelId: params.model,
      modelRegistry,
      cfg,
      agentDir,
    });
    if (!model) {
      return buildResult("unknown", "model_not_found", `Unknown model: ${params.provider}/${params.model}`);
    }

    // The account asked about is the only one that may answer, and pay: a model it doesn't offer ends the test here.
    if (params.profileId && !accountProbeDeps.servesModel(params.profileId, model.id)) {
      return buildResult(
        "unknown",
        "model_unavailable_on_account",
        `${params.profileId} does not serve ${params.provider}/${params.model}.`,
      );
    }

    // A probe of one account is the operator's (Test, `models list --probe`), for no turn (T-1207).
    const resolved = await accountProbeDeps.getApiKeyForModel({
      model,
      cfg,
      profileId: params.profileId,
      // No other account's key or sign-in resolves in its place, whatever keeps this one from answering.
      ...(params.profileId ? { allowedProfiles: [params.profileId], exactProfile: true } : {}),
      agentDir,
      turnContext: OUTSIDE_ANY_TURN,
    });
    // A provider plugin may rewrite the base URL or swap in a per-account
    // runtime token; skipping it would probe the wrong endpoint (same rule as
    // rotation's resolveBinding).
    const prepared = resolved.apiKey
      ? await accountProbeDeps.prepareProviderRuntimeAuth({
          provider: params.provider,
          config: cfg,
          env: process.env,
          context: {
            config: cfg,
            agentDir,
            env: process.env,
            provider: params.provider,
            modelId: model.id,
            model,
            apiKey: resolved.apiKey, // secret-scan-ok -- resolved credential handed to the provider plugin
            authMode: resolved.mode,
            profileId: resolved.profileId,
          },
        })
      : undefined;
    const boundModel: Model<Api> = prepared?.baseUrl ? { ...model, baseUrl: prepared.baseUrl } : model;
    // Non-mainstream transports (ollama, anthropic-vertex) register their API
    // implementation lazily; every direct completeSimple caller must prepare
    // the model first or dispatch dies with "No API provider registered"
    // (found live on mai, #500 -- the embedded runner did this implicitly).
    const effectiveModel = accountProbeDeps.prepareModelForSimpleCompletion({
      model: boundModel,
      cfg,
    });
    const context: Context = {
      messages: [{ role: "user", content: PROBE_PROMPT, timestamp: Date.now() }],
    };

    const reasoning = resolveGoogleProbeReasoning(effectiveModel);
    const message = await attemptProviderDispatch({
      provider: params.provider,
      modelId: params.model,
      profileId: resolved.profileId ?? params.profileId,
      phase: "probe",
      attempt: () =>
        accountProbeDeps.completeSimple(
          effectiveModel,
          context,
          withStreamAuthProfileId(
            {
              apiKey: prepared?.apiKey ?? resolved.apiKey, // secret-scan-ok -- resolved provider credential
              maxTokens,
              signal,
              maxRetries: 0,
              ...(reasoning ? { reasoning } : {}),
            },
            resolved.profileId ?? params.profileId,
          ),
        ),
      onAssessed: (seamAssessment) => {
        assessment = seamAssessment;
      },
    });
    // completeSimple resolves rather than throws for some in-band failures;
    // an error stop is a failed probe, not an OK.
    if (message.stopReason === "error" || message.stopReason === "aborted") {
      return buildFailure(
        new Error(message.errorMessage || "Provider returned an error."),
        signal.aborted ? "timeout" : undefined,
      );
    }
    return buildResult("ok");
  } catch (error) {
    if (signal.aborted) {
      return buildFailure(error, "timeout");
    }
    // The seam already classified this attempt exactly once; reuse its verdict
    // rather than re-deriving one from the message text.
    const seamReason = assessment && assessment.verdict !== "ok" ? assessment.verdict : undefined;
    return buildFailure(error, seamReason);
  }
}
