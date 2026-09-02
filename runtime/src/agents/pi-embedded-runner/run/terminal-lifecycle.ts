import type { EmbeddedPiRunMeta } from "../types.js";

export function buildResolvedRunTerminalErrorData(
  error: string,
  malformedToolCall?: EmbeddedPiRunMeta["malformedToolCall"],
): Record<string, unknown> & { phase: "error"; error: string } {
  return {
    phase: "error",
    error,
    ...(malformedToolCall ? { malformedToolCall } : {}),
  };
}
