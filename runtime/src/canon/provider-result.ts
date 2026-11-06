/**
 * Canon W4 core: provider result classification as an interface, and the
 * named dispatch seam.
 *
 * The operator's directive (canon.md ruling 12): the classifiers that read
 * provider API returns move to per-provider interfaces so each provider's
 * error shapes live with that provider, while the CENTRAL layer gathers the
 * response, sends it to the provider's interface for assessment, receives
 * back a common canonical shape, and logs what was retrieved and what was
 * decided.
 *
 * This module supplies the common shape (`ProviderResultAssessment`), the
 * interface (`ProviderResultClassifier`), the central entry
 * (`assessProviderResult`) with the one structured log line, and the seam:
 *
 * `attemptProviderDispatch` is THE NAMED DISPATCH SEAM -- the one point per
 * dispatch path where an attempt against a resolved binding starts. The
 * fault-injection spec's class O hooks it via `registerDispatchFaultHook`:
 * an active fault short-circuits the attempt with a synthetic canonical
 * failure instead of a real request, carrying `injected` provenance so an
 * injected verdict can never reach a durable writer
 * (private-repo/1p/plans/single-source-of-truth/sections/09-fault-injection.md, section 4).
 *
 * Wiring status: the seam is live and tested standalone; production call
 * sites (the embedded runner's attempt boundary and
 * `runWithAuthProfileRotation`'s `attempt()`) migrate onto it with the
 * classifier migration, so classification keeps happening exactly once per
 * attempt (`onAssessed` hands the seam's verdict to the caller's reporter --
 * see cooldown/failure-signal.ts's one-classification rule).
 */

import { createSubsystemLogger, type SubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { AuthProfileFailureReason, FailoverReason } from "./reason-policy.js";

const MESSAGE_EXCERPT_MAX_CHARS = 200;

export type ProviderResultPhase = "dispatch" | "refresh" | "probe";

/** The raw evidence handed to a classifier. Never credentials. */
export type ProviderResultInput = {
  provider: string;
  modelId?: string;
  profileId?: string;
  phase: ProviderResultPhase;
  /** The thrown error, for classifiers and the generic fallback. */
  error?: unknown;
  httpStatus?: number;
  /** Symbolic code as the provider returned it, when the caller has it. */
  providerCode?: string;
  message?: string;
};

/** The common canonical shape every assessment resolves to. Never prose. */
export type ProviderResultAssessment = {
  verdict: "ok" | FailoverReason;
  /** Reason to record on the profile, or null to not bench it. */
  profileFailureReason: AuthProfileFailureReason | null;
  /** Whether a sibling account of the same provider is worth trying. */
  shouldRotate: boolean;
  /** True only for a genuine account limit, never a transient throttle. */
  genuineRateLimit?: boolean;
  /** The full failure message, for verdict fidelity in callers' reporters.
   * The LOG carries only the bounded `evidence.messageExcerpt`. */
  message?: string;
  /** Structured OAuth refresh code (canon oauth-refresh vocabulary), when applicable. */
  refreshErrorCode?: string;
  retryAfterMs?: number;
  /** Present ONLY on fault-injected verdicts; a durable writer must refuse these. */
  injected?: { faultId: string };
  evidence: {
    httpStatus?: number;
    providerCode?: string;
    messageExcerpt?: string;
  };
};

/** Project an assessment into the account-failure verdict shape consumed by
 * the one-shot reporter, so a seam caller records the SAME classification it
 * observed instead of classifying twice (the one-classification rule). */
export function verdictFromAssessment(assessment: ProviderResultAssessment): {
  failoverReason: FailoverReason | null;
  profileFailureReason: AuthProfileFailureReason | null;
  shouldRotate: boolean;
  genuineRateLimit: boolean;
  message: string;
} {
  return {
    failoverReason: assessment.verdict === "ok" ? null : assessment.verdict,
    profileFailureReason: assessment.profileFailureReason,
    shouldRotate: assessment.shouldRotate,
    genuineRateLimit: assessment.genuineRateLimit ?? false,
    message: assessment.message ?? assessment.evidence.messageExcerpt ?? "",
  };
}

/**
 * One provider's classifier. Lives with the provider integration so the
 * provider's error shapes stay current as the provider changes them.
 * Returning undefined falls through to the generic classifier.
 */
export type ProviderResultClassifier = {
  provider: string;
  assess(input: ProviderResultInput): ProviderResultAssessment | undefined;
};

/**
 * Class O fault hook (W5). Consulted FIRST at the dispatch seam; an active
 * fault returns the synthetic canonical error to throw plus its assessment
 * (with `injected` provenance). Null means no fault, proceed for real.
 */
export type DispatchFaultHook = (input: {
  provider: string;
  modelId?: string;
  profileId?: string;
}) => { error: unknown; assessment: ProviderResultAssessment } | null;

const classifierRegistry = resolveGlobalMap<string, ProviderResultClassifier>(
  Symbol.for("player-one.canon.provider-result-classifiers.v1"),
);

/** Marker carrying a fault's assessment ON the synthetic error itself, so
 * injected provenance survives any re-entry into assessProviderResult (the
 * runner surfaces the throw as promptError and re-assesses it — without the
 * marker the drill would be re-classified generically and the durable-write
 * refusal would not hold). */
const INJECTED_ASSESSMENT = Symbol.for("player-one.canon.injected-assessment.v1");

function readInjectedAssessment(error: unknown): ProviderResultAssessment | undefined {
  if (error === null || typeof error !== "object") {
    return undefined;
  }
  const value = (error as Record<PropertyKey, unknown>)[INJECTED_ASSESSMENT];
  return value ? (value as ProviderResultAssessment) : undefined;
}

/**
 * Consult the class-O fault hook for a dispatch about to start. On a fault,
 * the synthetic error comes back MARKED with its assessment, so callers may
 * throw it into any failure path and the provenance still reaches the
 * reporter. Null means no fault: dispatch for real.
 */
export function consultDispatchFault(input: {
  provider: string;
  modelId?: string;
  profileId?: string;
}): { error: unknown; assessment: ProviderResultAssessment } | null {
  const fault = faultHookSlot.hook?.(input);
  if (!fault) {
    return null;
  }
  if (fault.error !== null && typeof fault.error === "object") {
    (fault.error as Record<PropertyKey, unknown>)[INJECTED_ASSESSMENT] = fault.assessment;
  }
  return fault;
}

const faultHookSlot = resolveGlobalSingleton<{ hook: DispatchFaultHook | null }>(
  Symbol.for("player-one.canon.dispatch-fault-hook.v1"),
  () => ({ hook: null }),
);

const deps = {
  logger: null as SubsystemLogger | null,
  /**
   * The generic fallback, injected lazily from the cooldown classifier at
   * first use so this module stays import-light and cycle-free.
   */
  genericClassify: null as
    | ((error: unknown) => {
        failoverReason: FailoverReason | null;
        profileFailureReason: AuthProfileFailureReason | null;
        shouldRotate: boolean;
        genuineRateLimit: boolean;
        message: string;
      })
    | null,
};

export const __testing = {
  setDepsForTest(overrides: Partial<typeof deps> | null) {
    deps.logger = overrides?.logger ?? null;
    deps.genericClassify = overrides?.genericClassify ?? null;
  },
  clearRegistryForTest() {
    classifierRegistry.clear();
    faultHookSlot.hook = null;
  },
};

function logger(): SubsystemLogger {
  deps.logger ??= createSubsystemLogger("canon-classify");
  return deps.logger;
}

async function genericClassify(error: unknown) {
  if (!deps.genericClassify) {
    const mod = await import("../agents/cooldown/provider-account-failure.js");
    deps.genericClassify = mod.classifyProviderAccountFailure;
  }
  return deps.genericClassify(error);
}

function excerpt(message: string | undefined): string | undefined {
  if (!message) {
    return undefined;
  }
  const flat = message.replace(/\s+/g, " ").trim();
  return flat.length > MESSAGE_EXCERPT_MAX_CHARS ? `${flat.slice(0, MESSAGE_EXCERPT_MAX_CHARS)}…` : flat;
}

export function registerProviderResultClassifier(classifier: ProviderResultClassifier): void {
  classifierRegistry.set(classifier.provider, classifier);
}

export function registerDispatchFaultHook(hook: DispatchFaultHook | null): void {
  faultHookSlot.hook = hook;
}

/**
 * The central assess-and-log entry: gather → provider interface → common
 * shape, with ONE structured line recording what was retrieved and what was
 * decided (operator ruling 12; injected verdicts carry `injected=true
 * fault=<id>` per the fault-injection spec).
 */
export async function assessProviderResult(input: ProviderResultInput): Promise<ProviderResultAssessment> {
  const injected = readInjectedAssessment(input.error);
  if (injected) {
    logAssessment(input, injected, "fault");
    return injected;
  }
  const own = classifierRegistry.get(input.provider)?.assess(input);
  let assessment: ProviderResultAssessment;
  if (own) {
    assessment = own;
  } else {
    const generic = await genericClassify(input.error);
    assessment = {
      verdict: generic.failoverReason ?? "unknown",
      profileFailureReason: generic.profileFailureReason,
      shouldRotate: generic.shouldRotate,
      genuineRateLimit: generic.genuineRateLimit,
      message: generic.message,
      evidence: {
        httpStatus: input.httpStatus,
        providerCode: input.providerCode,
        messageExcerpt: excerpt(input.message ?? generic.message),
      },
    };
  }
  logAssessment(input, assessment, own ? "provider" : "generic");
  return assessment;
}

function logAssessment(
  input: ProviderResultInput,
  assessment: ProviderResultAssessment,
  classifierKind: "provider" | "generic" | "fault",
): void {
  const meta: Record<string, unknown> = {
    evt: "provider_result",
    provider: input.provider,
    phase: input.phase,
    classifier: classifierKind,
    verdict: assessment.verdict,
    rotate: assessment.shouldRotate,
    ...(input.modelId ? { model: input.modelId } : {}),
    ...(input.profileId ? { profile: input.profileId } : {}),
    ...(assessment.evidence.httpStatus !== undefined ? { status: assessment.evidence.httpStatus } : {}),
    ...(assessment.evidence.providerCode ? { code: assessment.evidence.providerCode } : {}),
    ...(assessment.evidence.messageExcerpt ? { got: assessment.evidence.messageExcerpt } : {}),
    ...(assessment.refreshErrorCode ? { refreshCode: assessment.refreshErrorCode } : {}),
    ...(assessment.injected ? { injected: true, fault: assessment.injected.faultId } : {}),
  };
  if (assessment.verdict === "ok") {
    logger().debug("provider result assessed", meta);
  } else {
    logger().info("provider result assessed", meta);
  }
}

/**
 * THE NAMED DISPATCH SEAM. One call per attempt against a resolved binding.
 *
 * Order: (1) the class-O fault hook -- an active fault logs with injected
 * provenance, reports through `onAssessed`, and throws the synthetic
 * canonical error WITHOUT any provider request; (2) the real attempt;
 * (3) on failure, exactly one assessment, logged, handed to `onAssessed`,
 * and the ORIGINAL error rethrown so caller error paths are unchanged.
 */
export async function attemptProviderDispatch<T>(params: {
  provider: string;
  modelId?: string;
  profileId?: string;
  phase?: ProviderResultPhase;
  attempt: () => Promise<T>;
  /** Receives the single per-attempt assessment; wire the caller's failure
   * reporter here instead of re-classifying (one-classification rule). */
  onAssessed?: (assessment: ProviderResultAssessment, error: unknown) => void;
}): Promise<T> {
  const phase = params.phase ?? "dispatch";
  const fault = consultDispatchFault({
    provider: params.provider,
    modelId: params.modelId,
    profileId: params.profileId,
  });
  if (fault) {
    logAssessment(
      { provider: params.provider, modelId: params.modelId, profileId: params.profileId, phase },
      fault.assessment,
      "fault",
    );
    params.onAssessed?.(fault.assessment, fault.error);
    throw fault.error;
  }
  try {
    return await params.attempt();
  } catch (error) {
    const assessment = await assessProviderResult({
      provider: params.provider,
      modelId: params.modelId,
      profileId: params.profileId,
      phase,
      error,
      message: error instanceof Error ? error.message : String(error),
    });
    params.onAssessed?.(assessment, error);
    throw error;
  }
}
