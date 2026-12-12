import { ENGRAM_FAILURE_PERMANENCE, ENGRAM_FAILURE_SCOPES, type EngramFailureClassification } from "./types.js";

const FAILURE_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[_-][a-z0-9]+)*$/;

function requiredText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) {
    return null;
  }
  return normalized;
}

function requiredKey(value: unknown): string | null {
  const normalized = requiredText(value, 100);
  return normalized && FAILURE_KEY_PATTERN.test(normalized) ? normalized : null;
}

export function parseEngramFailureClassification(value: unknown): EngramFailureClassification | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  const scope = ENGRAM_FAILURE_SCOPES.find((item) => item === candidate.scope);
  const permanence = ENGRAM_FAILURE_PERMANENCE.find((item) => item === candidate.permanence);
  const category = requiredKey(candidate.category);
  const code = requiredKey(candidate.code);
  const reason = requiredText(candidate.reason, 2_000);
  const remediation = requiredText(candidate.remediation, 2_000);
  if (!scope || !permanence || !category || !code || !reason || !remediation) {
    return null;
  }
  return { scope, permanence, category, code, reason, remediation };
}

export function parseEngramFailureFromError(error: unknown): EngramFailureClassification | null {
  if (!error || typeof error !== "object") {
    return null;
  }
  return parseEngramFailureClassification((error as { engramFailure?: unknown }).engramFailure);
}

/**
 * A health check went unanswered AND the run's session has written nothing for
 * longer than the idle limit (old tracker #627). The unanswered probe alone is
 * not evidence: it can only join the run between model turns, and a long
 * generation blocks it for minutes. Silence is the evidence.
 *
 * `system`, never `memory_space`: an unresponsive run is the coordinator's
 * problem, and a `memory_space` scope here would disable an innocent Space.
 * Before this the lease sweep faulted with no classification at all, which is
 * why the operator notice lost its Classification and Remediation lines.
 */
export function engramRunSilentFailure(slug: string, idleMs: number): EngramFailureClassification {
  const minutes = Math.max(1, Math.round(idleMs / 60_000));
  return {
    scope: "system",
    permanence: "transient",
    category: "health_supervision",
    code: "run_silent",
    reason:
      `Engram run for Memory Space ${JSON.stringify(slug)} did not acknowledge the gateway health check ` +
      `and has written nothing for ${minutes} minutes.`,
    remediation:
      "No Memory Space action is needed. The run was stopped as unresponsive; sleep resumes when the cooldown lapses or an operator clears it.",
  };
}

/**
 * A run that ended without calling `memory_system_sleep_complete`
 * (old tracker #710). The coordinator cannot tell a model that finished
 * quietly from a run that failed, so it still fails closed -- but for THIS
 * Memory Space only: `memory_space` scope, and never `permanent`, so nothing
 * disables the space and the sibling spaces keep sleeping.
 */
export function engramUnverifiedCompletionFailure(slug: string): EngramFailureClassification {
  return {
    scope: "memory_space",
    permanence: "unknown",
    category: "completion",
    code: "completion_unverified",
    reason:
      `Engram run for Memory Space ${JSON.stringify(slug)} ended without calling memory_system_sleep_complete, ` +
      "so its work could not be verified.",
    remediation:
      "Check the run's transcript for whether the consolidation finished. Only this Memory Space waits: " +
      "sleep for it resumes when its cooldown lapses or an operator clears the cooldown.",
  };
}

/**
 * A run whose session ended on a runtime error rather than a verdict
 * (local-ai #6): the embedded agent's attempt failed, in the reported case on
 * a provider WebSocket error eighteen minutes and half an inbox into a sleep.
 * The error is the runtime's or the provider's, never the Memory Space's, so
 * `system` and `transient`: the global cooldown applies and sleep resumes by
 * itself. The consolidation already written is on disk through the run's own
 * leases, and the notes it did not reach are still in the inbox, so the next
 * run carries on where this one stopped; nothing is duplicated or lost.
 */
export function engramRunErroredFailure(slug: string, error: string | undefined): EngramFailureClassification {
  const detail = error?.trim() ? `: ${error.trim()}` : "";
  return {
    scope: "system",
    permanence: "transient",
    category: "runtime",
    code: "run_errored",
    reason: `Engram run for Memory Space ${JSON.stringify(slug)} ended on a runtime error before it could report completion${detail}`,
    remediation:
      "No Memory Space action is needed. The consolidation the run had already written is kept, and the notes it did not reach " +
      "stay in the inbox for the next run, which is scheduled when the cooldown lapses or an operator clears it. " +
      "If the error names a provider, check that provider's health and credentials.",
  };
}

/**
 * A run recovered by the lease sweep. Always `system`: an expired lease is the
 * coordinator's problem, never the Memory Space's, and a `memory_space` scope
 * would disable an innocent Space (old tracker #627). Before this the sweep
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

/**
 * A launch that was refused before any run started (T-1211): e.g. a role/scope
 * refusal or missing owner at `adapter.launch()`. Because no model turn ran,
 * only this Memory Space waits for a short retry (minutes, backed off well
 * under an hour); four distinct Spaces hitting the same refusal still pause
 * sleep everywhere through the systemic counter.
 */
export function engramLaunchRefusedFailure(slug: string, error: string): EngramFailureClassification {
  const detail = error.trim() ? `: ${error.trim()}` : "";
  return {
    scope: "memory_space",
    permanence: "transient",
    category: "launch",
    code: "launch_refused",
    reason: `Engram launch failed for Memory Space ${JSON.stringify(slug)}${detail}`,
    remediation:
      "No run started, so only this Memory Space waits for a short retry. If several Spaces hit the same launch refusal, sleep pauses everywhere.",
  };
}

/**
 * The target Memory Space binding changed while its Engram run was launching
 * (T-1211). The coordinator aborts that launched session first, then parks
 * only this Memory Space for a short retry; if the abort cannot be confirmed,
 * the coordinator escalates to the global path.
 */
export function engramLaunchBindingChangedFailure(slug: string): EngramFailureClassification {
  return {
    scope: "memory_space",
    permanence: "transient",
    category: "target_binding",
    code: "binding_changed_during_launch",
    reason: `The target Memory Space binding for ${JSON.stringify(slug)} changed while its Engram run was launching.`,
    remediation:
      "Its launched session was stopped and only this Memory Space waits for a short retry with the current binding.",
  };
}

/**
 * A run that called `memory_system_sleep_complete` with suspicious or
 * unverified completion output (no verified reduction in admitted pending work,
 * or missing/contradictory cleanup attestation; T-1211). Parks only this
 * Memory Space on the standard 1d->7d backoff; the 4/6 systemic counter still
 * catches shared failures across Spaces.
 */
export function engramSuspiciousCompletionFailure(
  code:
    | "cleanup_attestation_missing"
    | "cleanup_marker_remains"
    | "cleanup_admitted_without_work"
    | "completion_no_progress",
  reason: string,
): EngramFailureClassification {
  return {
    scope: "memory_space",
    permanence: "unknown",
    category: "completion",
    code,
    reason,
    remediation:
      "Check the run's transcript for why completion could not be verified. Only this Memory Space waits: " +
      "sleep for it resumes when its cooldown lapses or an operator clears the cooldown.",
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

/**
 * A fault confined to one Memory Space that is not certainly permanent
 * (old tracker #775). It parks only that Space for a cooldown; the systemic
 * counter decides whether several Spaces failing the same way pause sleep
 * everywhere.
 */
export function isParkableMemorySpaceFailure(
  failure: EngramFailureClassification | null | undefined,
): failure is EngramFailureClassification & {
  scope: "memory_space";
  permanence: "transient" | "unknown";
} {
  return failure?.scope === "memory_space" && (failure.permanence === "transient" || failure.permanence === "unknown");
}

/**
 * What "failed the same way" means to the systemic counter: the
 * classification's own category and code, never its free-text reason. A
 * hyphen and an underscore are the same separator, so a code spelt both ways
 * by two runs still counts once per Space.
 */
export function engramFailureSignature(failure: Pick<EngramFailureClassification, "category" | "code">): string {
  const key = (value: string) => value.trim().toLowerCase().replaceAll("-", "_");
  return `${key(failure.category)}/${key(failure.code)}`;
}

export function unclassifiedEngramFailureReason(input: { failure?: unknown; error?: unknown }): string {
  const error = requiredText(input.error, 2_000);
  if (error) {
    return error;
  }
  if (input.failure && typeof input.failure === "object" && !Array.isArray(input.failure)) {
    const reason = requiredText((input.failure as Record<string, unknown>).reason, 2_000);
    if (reason) {
      return reason;
    }
  }
  return "Engram reported a failure without a complete valid classification.";
}
