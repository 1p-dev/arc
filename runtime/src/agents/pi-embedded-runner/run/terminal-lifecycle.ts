import type { EmbeddedPiRunMeta } from "../types.js";

export function buildResolvedRunTerminalErrorData(
  error: string,
  malformedToolCall?: EmbeddedPiRunMeta["malformedToolCall"],
  /** The run's error kind (`EmbeddedPiRunMeta.error.kind`), for a reader that tells one failure from another. */
  errorKind?: NonNullable<EmbeddedPiRunMeta["error"]>["kind"],
): Record<string, unknown> & { phase: "error"; error: string } {
  return {
    phase: "error",
    error,
    ...(malformedToolCall ? { malformedToolCall } : {}),
    ...(errorKind ? { errorKind } : {}),
  };
}
