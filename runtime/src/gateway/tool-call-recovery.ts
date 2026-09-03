import type { DeliverSessionInputParams, SessionInputRunDelivery } from "../agents/session-input/types.js";
import type { InputSystemEntry } from "../sessions/system-entry.js";

export const TOOL_CALL_RECOVERY_MAX_ATTEMPTS = 3;

export type MalformedToolCallLifecycleData = {
  toolName?: string;
  parseError: string;
};

export type ToolCallRecoveryRunContext = {
  inputSystemEntry?: InputSystemEntry;
  delivery?: SessionInputRunDelivery;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function cleanString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.replaceAll(/\s+/g, " ").trim();
  return text ? text.slice(0, maxLength) : undefined;
}

export function normalizeMalformedToolCallLifecycleData(value: unknown): MalformedToolCallLifecycleData | undefined {
  const record = asRecord(value);
  const parseError = cleanString(record?.parseError, 500);
  if (!record || !parseError) {
    return undefined;
  }
  const rawToolName = cleanString(record.toolName, 160);
  const toolName = rawToolName && /^[a-zA-Z0-9_.:-]+$/.test(rawToolName) ? rawToolName : undefined;
  return {
    ...(toolName ? { toolName } : {}),
    parseError,
  };
}

function readCurrentRecovery(
  input: InputSystemEntry | undefined,
): { kind: "fresh" } | { kind: "continuation"; attempt: number; rootRunId: string } | { kind: "invalid" } {
  if (input?.type !== "tool-call-recovery") {
    return { kind: "fresh" };
  }
  const data = input.data;
  const attempt = data?.attempt;
  const rootRunId = cleanString(data?.rootRunId, 300);
  if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1 || !rootRunId) {
    return { kind: "invalid" };
  }
  return { kind: "continuation", attempt, rootRunId };
}

/**
 * Build the next correction turn. The attempt count lives only in the typed
 * recovery chain, so a successful correction or any fresh external turn
 * naturally resets the next malformed-call episode to attempt one.
 */
export function buildToolCallRecoveryDelivery(params: {
  sessionKey: string;
  runId: string;
  failure: MalformedToolCallLifecycleData;
  runContext?: ToolCallRecoveryRunContext;
}): DeliverSessionInputParams | undefined {
  const sessionKey = cleanString(params.sessionKey, 1_000);
  const runId = cleanString(params.runId, 300);
  if (!sessionKey || !runId) {
    return undefined;
  }
  const current = readCurrentRecovery(params.runContext?.inputSystemEntry);
  if (current.kind === "invalid") {
    return undefined;
  }
  const currentAttempt = current.kind === "continuation" ? current.attempt : 0;
  if (currentAttempt >= TOOL_CALL_RECOVERY_MAX_ATTEMPTS) {
    return undefined;
  }
  const rootRunId = current.kind === "continuation" ? current.rootRunId : runId;
  const attempt = currentAttempt + 1;
  const toolLabel = params.failure.toolName
    ? `The previous ${params.failure.toolName} tool call`
    : "The previous tool call";
  const text =
    `${toolLabel} was not run because its arguments were malformed JSON. ` +
    "Retry that tool call now with complete valid JSON. Review the preceding tool results and do not repeat any call that already succeeded. " +
    `Automatic correction attempt ${attempt} of ${TOOL_CALL_RECOVERY_MAX_ATTEMPTS}.`;

  return {
    sessionKey,
    idempotencyKey: `${rootRunId}:tool-call-recovery:${attempt}`,
    input: {
      kind: "system",
      type: "tool-call-recovery",
      severity: "warn",
      text,
      rollupKey: `tool-call-recovery:${rootRunId}`,
      modelContextLimit: 1,
      data: {
        source: "tool-call-recovery",
        rootRunId,
        sourceRunId: runId,
        attempt,
        maxAttempts: TOOL_CALL_RECOVERY_MAX_ATTEMPTS,
        parseError: params.failure.parseError,
        ...(params.failure.toolName ? { toolName: params.failure.toolName } : {}),
      },
    },
    ...(params.runContext?.delivery ? { delivery: params.runContext.delivery } : {}),
    steerMode: "defer",
  };
}
