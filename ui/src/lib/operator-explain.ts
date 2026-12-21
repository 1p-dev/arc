/**
 * "Explain more" on a question the operator is asked (Frank, 26 Nov 2026): one call, `operator.explainRequest`, from
 * every surface that draws the button (the org pop-up's card, the bell). It is not an answer: the question stays
 * open, and the chat that asked is asked, as a turn, to explain it. The runtime takes one press a minute per
 * question; a press within the minute is accepted and writes nothing (`explained: false`), so the card says the same
 * either way.
 */

type GatewayRequest = (method: string, params: Record<string, unknown>) => Promise<{ ok?: boolean; payload?: unknown } | undefined>;

/**
 * `not-waiting`: no such request, or it was answered, cancelled or timed out. `no-chat`: it was not asked from a chat
 * (a flow, a job, a notice), so nobody can explain it. `unavailable`: the call failed or came back in a shape this
 * does not know.
 */
export type ExplainFailure = "not-waiting" | "no-chat" | "unavailable";

export type ExplainResult = { ok: true } | { ok: false; reason: ExplainFailure };

/** "Explain more" on a card: when the person last asked (from the request), and the call that asks. */
export type QuestionExplain = {
  /** When the operator last pressed "Explain more" (ms), as the request says; null when they have not since it changed. */
  askedAt: number | null;
  ask: () => Promise<ExplainResult>;
};

export const EXPLAIN_FAILURE_WORDS: Record<ExplainFailure, string> = {
  "not-waiting": "This question is not waiting any more.",
  "no-chat": "No chat asked this, so nobody can explain it.",
  unavailable: "Could not ask. Try again.",
};

/** The runtime's `error` codes (`operator.explainRequest`). */
const REASON_OF_ERROR: ReadonlyMap<string, ExplainFailure> = new Map<string, ExplainFailure>([
  ["not_found", "not-waiting"],
  ["already_answered", "not-waiting"],
  ["already_cancelled", "not-waiting"],
  ["already_timed_out", "not-waiting"],
  ["not_a_question", "no-chat"],
  ["no_chat", "no-chat"],
]);

/** Ask the chat behind this request to explain it. Never throws. */
export async function explainRequest(requestId: string, request: GatewayRequest): Promise<ExplainResult> {
  if (!requestId) return { ok: false, reason: "unavailable" };
  let response: Awaited<ReturnType<GatewayRequest>>;
  try {
    response = await request("operator.explainRequest", { requestId });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  // As for an answer, the runtime puts its reason in the payload, also when `ok` is false.
  const payload = response?.payload as { ok?: unknown; error?: unknown } | undefined;
  if (response?.ok === true && payload?.ok === true) return { ok: true };
  const code = typeof payload?.error === "string" ? payload.error : "";
  return { ok: false, reason: REASON_OF_ERROR.get(code) ?? "unavailable" };
}
