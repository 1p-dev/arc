/**
 * Exported for declaration emit, not for callers: `createSensitiveToolResultDetails`
 * returns a type that mentions this symbol, so any module that exports a function
 * whose inferred return type reaches it fails to emit a .d.ts (TS4058) while the
 * symbol cannot be named. `agents/tools/oc-vault-tool.ts` is the first such module
 * and hit exactly that when chunk 18 moved it into the runtime program.
 */
export const SENSITIVE_TOOL_RESULT = Symbol.for("player-one.sensitive-tool-result.v1");
const DEFAULT_PLACEHOLDER = "[vault value redacted]";

export type SensitiveToolResultProjection = {
  /** Replacement text written to transcripts, UI events, and observers. */
  text?: string;
  /** Non-secret metadata written beside `{ sensitive: true, redacted: true }`. */
  details?: Record<string, unknown>;
};

type SensitiveMarker = {
  version: 1;
  projection?: SensitiveToolResultProjection;
};

export type SensitiveDetails = Record<PropertyKey, unknown> & {
  [SENSITIVE_TOOL_RESULT]: SensitiveMarker;
};

export function createSensitiveToolResultDetails(
  details: Record<string, unknown> = {},
  projection?: SensitiveToolResultProjection,
): SensitiveDetails {
  const marked = { ...details } as SensitiveDetails;
  const marker: SensitiveMarker = projection ? { version: 1, projection } : { version: 1 };
  Object.defineProperty(marked, SENSITIVE_TOOL_RESULT, {
    value: marker,
    enumerable: true,
    configurable: false,
    writable: false,
  });
  return marked;
}

function readSensitiveMarker(value: unknown): SensitiveMarker | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const details = (value as { details?: unknown }).details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  const marker = (details as SensitiveDetails)[SENSITIVE_TOOL_RESULT];
  return marker?.version === 1 ? marker : undefined;
}

/** Did the tool mark this result as a value it hands over on purpose (an `oc_vault` read or `run_notice` URL)? */
export function hasSensitiveMarker(value: unknown): boolean {
  return readSensitiveMarker(value) !== undefined;
}

/** Returns a minimal projection safe for transcripts, UI events and observers. */
export function redactSensitiveToolResult<T>(value: T): T {
  const marker = readSensitiveMarker(value);
  if (!marker) {
    return value;
  }
  const source = value as Record<string, unknown>;
  const projection = marker.projection;
  const redacted: Record<string, unknown> = {
    content: [{ type: "text", text: projection?.text ?? DEFAULT_PLACEHOLDER }],
    details: { ...projection?.details, sensitive: true, redacted: true },
  };
  for (const key of ["role", "toolCallId", "toolName", "isError", "timestamp"] as const) {
    if (key in source) {
      redacted[key] = source[key];
    }
  }
  return redacted as T;
}
