import type { Request } from "./org-snapshot";

/**
 * Answering a question the person is asked: one call, `operator.respondToRequest`, the same the bell makes
 * (`useOperatorRequests.respond`), so the asker gets the answer on the channel it waits on. This is the UI's own
 * connection, so the answer is the person's plainly (`via: "in-app"`).
 *
 * The answer is the request's, never the asking chat's: it goes to the id of the card it was given, and a card that
 * is no longer waiting is refused by the runtime, which this maps to words.
 */

/** The gateway call and the clock: injected so the tests run it as it is. */
export type AnswerDeps = { request: Request; now: () => number };

/**
 * `not-waiting`: no such request, or it was cancelled or timed out. `already-answered`: answered here, in the bell or
 * on another channel. `not-a-question`: the runtime holds it as a notice. `unavailable`: the call failed or came
 * back in a shape this does not know, so it is never reported as an answer.
 */
export type AnswerFailure = "empty" | "not-waiting" | "already-answered" | "not-a-question" | "unavailable";

export type AnswerResult = { ok: true; answeredAt: number; answer: string } | { ok: false; reason: AnswerFailure };

export const ANSWER_FAILURE_WORDS: Record<AnswerFailure, string> = {
  empty: "Write an answer first.",
  "not-waiting": "This question is not waiting any more.",
  "already-answered": "This question has been answered already.",
  "not-a-question": "This one cannot be answered here. Open the chat.",
  unavailable: "The answer could not be sent. Try again.",
};

/** The runtime's `error` codes for a request that cannot be answered (`respondToOperatorRequest`). */
const REASON_OF_ERROR: ReadonlyMap<string, AnswerFailure> = new Map<string, AnswerFailure>([
  ["not_found", "not-waiting"],
  ["already_cancelled", "not-waiting"],
  ["already_timed_out", "not-waiting"],
  ["already_answered", "already-answered"],
  ["not_a_question", "not-a-question"],
]);

type Respond = { ok?: boolean; error?: unknown };

/** Answer the request with this text, exactly as written. Never throws. */
export async function answerNeed(requestId: string, answer: string, deps: AnswerDeps): Promise<AnswerResult> {
  if (answer.trim() === "") return { ok: false, reason: "empty" };
  if (!requestId) return { ok: false, reason: "unavailable" };
  let response: Awaited<ReturnType<Request>>;
  try {
    response = await deps.request("operator.respondToRequest", { requestId, answer, via: "in-app" });
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  // The runtime answers `{ ok, payload: { ok, error? } }` and puts the reason in the payload, also when `ok` is false.
  const payload = response?.payload as Respond | undefined;
  if (response?.ok === true && payload?.ok === true) return { ok: true, answeredAt: deps.now(), answer };
  const code = typeof payload?.error === "string" ? payload.error : "";
  return { ok: false, reason: REASON_OF_ERROR.get(code) ?? "unavailable" };
}
