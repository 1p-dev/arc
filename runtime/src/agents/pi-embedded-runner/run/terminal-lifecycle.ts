import type { TerminalModelFailurePresentation } from "../../model-fallback-failure.js";
import type { EmbeddedPiRunMeta } from "../types.js";

export function buildResolvedRunTerminalErrorData(
  error: string,
  malformedToolCall?: EmbeddedPiRunMeta["malformedToolCall"],
  /** The run's error kind (`EmbeddedPiRunMeta.error.kind`), for a reader that tells one failure from another. */
  errorKind?: NonNullable<EmbeddedPiRunMeta["error"]>["kind"],
  /** The chat's error card in the runtime's own words, when the run has them; without it the card writes its own. */
  modelFailure?: TerminalModelFailurePresentation,
): Record<string, unknown> & { phase: "error"; error: string } {
  return {
    phase: "error",
    error,
    ...(malformedToolCall ? { malformedToolCall } : {}),
    ...(errorKind ? { errorKind } : {}),
    ...(modelFailure ? { modelFailure } : {}),
  };
}
