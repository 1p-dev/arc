import {
  ENGRAM_FAILURE_PERMANENCE,
  ENGRAM_FAILURE_SCOPES,
  type EngramFailureClassification,
} from "./types.js";

const FAILURE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;

function requiredText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) return null;
  return normalized;
}

function requiredKey(value: unknown): string | null {
  const normalized = requiredText(value, 100);
  return normalized && FAILURE_KEY_PATTERN.test(normalized) ? normalized : null;
}

export function parseEngramFailureClassification(
  value: unknown,
): EngramFailureClassification | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  const scope = ENGRAM_FAILURE_SCOPES.find((item) => item === candidate.scope);
  const permanence = ENGRAM_FAILURE_PERMANENCE.find((item) => item === candidate.permanence);
  const category = requiredKey(candidate.category);
  const code = requiredKey(candidate.code);
  const reason = requiredText(candidate.reason, 2_000);
  const remediation = requiredText(candidate.remediation, 2_000);
  if (!scope || !permanence || !category || !code || !reason || !remediation) return null;
  return { scope, permanence, category, code, reason, remediation };
}

export function parseEngramFailureFromError(error: unknown): EngramFailureClassification | null {
  if (!error || typeof error !== "object") return null;
  return parseEngramFailureClassification((error as { engramFailure?: unknown }).engramFailure);
}

/**
 * The gateway asked, could not get the question to the run, and gave up
 * (agency-agent#627). This is a coordinator-side delivery fault, so its scope
 * is `system` and never `memory_space`: nothing is wrong with the Space, and a
 * `memory_space` scope here would disable an innocent Space instead.
 *
 * Before this existed, the lease-recovery sweep faulted with no classification
 * at all, which is why the operator notice lost its Classification and
 * Remediation lines and said only "Engram run missed its health-check
 * deadline" -- a run that had never been asked anything.
 */
export function engramHealthCheckUndeliveredFailure(slug: string): EngramFailureClassification {
  return {
    scope: "system",
    permanence: "transient",
    category: "health_supervision",
    code: "health_check_undelivered",
    reason:
      `Engram could not deliver its health check to the run for Memory Space ${JSON.stringify(slug)}. ` +
      `The run did not accept the check within the delivery window, so it could not be confirmed healthy.`,
    remediation:
      "No Memory Space action is needed. The run was stopped as a precaution; sleep resumes when the cooldown lapses or an operator clears it.",
  };
}

/**
 * A run recovered by the lease sweep. Always `system`: an expired lease is the
 * coordinator's problem, never the Memory Space's, and a `memory_space` scope
 * would disable an innocent Space (agency-agent#627). Before this the sweep
 * faulted with no classification at all, which is why the operator notice lost
 * its Classification and Remediation lines.
 */
export function engramRecoveredLeaseFailure(input: {
  slug: string;
  foreignOwner: boolean;
  ambiguousLaunch: boolean;
  reason: string;
}): EngramFailureClassification {
  const code = input.foreignOwner
    ? "gateway_restart"
    : input.ambiguousLaunch
      ? "launch_lease_expired"
      : "run_lease_expired";
  return {
    scope: "system",
    permanence: "transient",
    category: input.foreignOwner ? "runtime" : "health_supervision",
    code,
    reason: input.reason,
    remediation: input.foreignOwner
      ? `No Memory Space action is needed. The run for ${JSON.stringify(input.slug)} did not survive a gateway restart and will be scheduled again.`
      : `No Memory Space action is needed. The run for ${JSON.stringify(input.slug)} was stopped because its lease lapsed before it could be confirmed healthy.`,
  };
}

export function isPermanentMemorySpaceFailure(
  failure: EngramFailureClassification | null | undefined,
): failure is EngramFailureClassification & {
  scope: "memory_space";
  permanence: "permanent";
} {
  return failure?.scope === "memory_space" && failure.permanence === "permanent";
}

export function unclassifiedEngramFailureReason(input: {
  failure?: unknown;
  error?: unknown;
}): string {
  const error = requiredText(input.error, 2_000);
  if (error) return error;
  if (input.failure && typeof input.failure === "object" && !Array.isArray(input.failure)) {
    const reason = requiredText((input.failure as Record<string, unknown>).reason, 2_000);
    if (reason) return reason;
  }
  return "Engram reported a failure without a complete valid classification.";
}
