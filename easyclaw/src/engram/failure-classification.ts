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
