import type { AbortReason } from "../abort-reason.js";

type EmbeddedRunOutcomeLike = {
  payloads?: ReadonlyArray<unknown>;
  meta: {
    error?: unknown;
    aborted?: boolean;
    abortReason?: AbortReason;
    stopReason?: string;
  };
};

/** True only when the selected candidate produced a usable answer. */
export function didAgentRunAnswerSuccessfully(result: EmbeddedRunOutcomeLike): boolean {
  const controlledYield =
    result.meta.aborted === true &&
    result.meta.abortReason === "sessions_yield" &&
    result.meta.stopReason === "end_turn";
  if (result.meta.error || (result.meta.aborted === true && !controlledYield)) {
    return false;
  }
  if (
    result.meta.stopReason === "error" ||
    result.meta.stopReason === "timeout" ||
    result.meta.stopReason === "aborted"
  ) {
    return false;
  }
  return !(
    result.payloads?.length &&
    result.payloads.every(
      (payload) =>
        typeof payload === "object" &&
        payload !== null &&
        "isError" in payload &&
        payload.isError === true,
    )
  );
}
