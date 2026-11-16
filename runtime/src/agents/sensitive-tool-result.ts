/**
 * Exported for declaration emit, not for callers: `createSensitiveToolResultDetails`
 * returns a type that mentions this symbol, so any module that exports a function
 * whose inferred return type reaches it fails to emit a .d.ts (TS4058) while the
 * symbol cannot be named. `agents/tools/oc-vault-tool.ts` is the first such module
 * and hit exactly that when chunk 18 moved it into the runtime program.
 */
export const SENSITIVE_TOOL_RESULT = Symbol.for("player-one.sensitive-tool-result.v1");
const DEFAULT_PLACEHOLDER = "[vault value redacted]";

type SensitiveMarker = {
  version: 1;
};

export type SensitiveDetails = Record<PropertyKey, unknown> & {
  [SENSITIVE_TOOL_RESULT]: SensitiveMarker;
};

export function createSensitiveToolResultDetails(details: Record<string, unknown> = {}): SensitiveDetails {
  const marked = { ...details } as SensitiveDetails;
  Object.defineProperty(marked, SENSITIVE_TOOL_RESULT, {
    value: { version: 1 } satisfies SensitiveMarker,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return marked;
}

/** Did the tool mark this result as a value it hands over on purpose (an `oc_vault` read)? */
export function hasSensitiveMarker(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const details = (value as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return false;
  }
  const marker = (details as SensitiveDetails)[SENSITIVE_TOOL_RESULT];
  return marker?.version === 1;
}

/** Returns a minimal projection safe for transcripts, UI events and observers. */
export function redactSensitiveToolResult<T>(value: T): T {
  if (!hasSensitiveMarker(value)) {
    return value;
  }
  const source = value as Record<string, unknown>;
  const redacted: Record<string, unknown> = {
    content: [{ type: "text", text: DEFAULT_PLACEHOLDER }],
    details: { sensitive: true, redacted: true },
  };
  for (const key of ["role", "toolCallId", "toolName", "isError", "timestamp"] as const) {
    if (key in source) {
      redacted[key] = source[key];
    }
  }
  return redacted as T;
}
