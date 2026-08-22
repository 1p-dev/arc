/**
 * Why a turn produced no text.
 *
 * The OpenAI-compatible surfaces used to substitute the sentence "No response
 * from OpenClaw." for empty content and send it with a 200 and a normal
 * finish reason, so a caller could not tell "the turn produced nothing" from
 * "the assistant said that sentence". Automations stored it as the reply
 * (#545). Operator ruling, verbatim: **"never fabricate prose"**.
 *
 * What replaces it: the content is whatever the run produced, empty when it
 * produced nothing, and an ADDITIVE field says which kind of empty. A naive
 * client sees an empty reply rather than a fabricated one; an informed client
 * can tell the cases apart without parsing prose.
 *
 * The vocabulary is deliberately small, and every value is derived from
 * something the run actually reports rather than guessed at:
 *
 *   interrupted  the run was aborted (`meta.aborted`) -- a stop, a timeout, a
 *                superseding turn. `meta.abortReason` carries the detail.
 *   tool_only    the turn ended on tool calls (`meta.stopReason === "tool_calls"`)
 *                and produced no prose alongside them.
 *   no_output    the run finished and produced nothing. The honest catch-all:
 *                it claims only what it can see.
 *
 * There is deliberately no value for "failed": a failure throws and is
 * classified into an HTTP error, and a drain answers 503 `gateway_restarting`
 * (#509). This field is only for a turn that SUCCEEDED and was empty.
 */

export const EMPTY_TURN_REASONS = ["interrupted", "tool_only", "no_output"] as const;

export type EmptyTurnReason = (typeof EMPTY_TURN_REASONS)[number];

type RunMetaShape = {
  aborted?: unknown;
  stopReason?: unknown;
  pendingToolCalls?: unknown;
};

function readMeta(result: unknown): RunMetaShape | undefined {
  const meta = (result as { meta?: unknown } | null | undefined)?.meta;
  return meta && typeof meta === "object" ? (meta as RunMetaShape) : undefined;
}

/**
 * Which kind of empty this turn was. Callers pass the text they are about to
 * send: a turn with content has no empty reason, which is what keeps the field
 * off every ordinary response.
 */
export function resolveEmptyTurnReason(params: {
  result: unknown;
  producedText: string;
}): EmptyTurnReason | undefined {
  if (params.producedText.trim().length > 0) {
    return undefined;
  }
  const meta = readMeta(params.result);
  if (meta?.aborted === true) {
    return "interrupted";
  }
  const toolCalls = meta?.pendingToolCalls;
  if (meta?.stopReason === "tool_calls" || (Array.isArray(toolCalls) && toolCalls.length > 0)) {
    return "tool_only";
  }
  return "no_output";
}

/**
 * The additive field, as it appears on the wire, or nothing when the turn had
 * content. Spread into the response object so an ordinary answer is byte-for-
 * byte what it was before this change.
 *
 * Named with a vendor prefix because it is an extension to a contract we do
 * not own: an OpenAI-compatible client ignores fields it does not know, and a
 * bare `empty_reason` would be a plausible thing for the real API to add later
 * with different semantics.
 */
export function emptyTurnField(reason: EmptyTurnReason | undefined): {
  easy_empty_reason?: EmptyTurnReason;
} {
  return reason ? { easy_empty_reason: reason } : {};
}
