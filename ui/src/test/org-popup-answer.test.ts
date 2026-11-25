import { describe, expect, it, vi } from "vitest";
import { ANSWER_FAILURE_WORDS, answerNeed, type AnswerDeps, type AnswerFailure } from "@/components/org-popup/answer-need";

type Envelope = Awaited<ReturnType<AnswerDeps["request"]>>;

function deps(response: Envelope | Error) {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    void method;
    void params;
    if (response instanceof Error) throw response;
    return response;
  });
  const value: AnswerDeps = { request, now: () => 1234 };
  return { request, value };
}

/** What the runtime answers when it records the answer: `respond(result.ok, result)` of `respondToOperatorRequest`. */
const RECORDED: Envelope = { ok: true, payload: { ok: true, sourceHandled: true, request: { id: "req-1", status: "answered" } } };

/** What it answers when it cannot: the reason rides in the payload, and the frame is not ok. */
const refused = (error: string): Envelope => ({ ok: false, payload: { ok: false, sourceHandled: false, error } });

describe("answering a question the person is asked", () => {
  it("calls operator.respondToRequest with the request's id, the answer as written and via in-app, once", async () => {
    const { request, value } = deps(RECORDED);
    const result = await answerNeed("req-1", "Merge", value);
    expect(result).toEqual({ ok: true, answeredAt: 1234, answer: "Merge" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("operator.respondToRequest", { requestId: "req-1", answer: "Merge", via: "in-app" });
  });

  it("sends an answer made of markup as the same plain text it was given, and nothing else", async () => {
    const { request, value } = deps(RECORDED);
    const hostile = '<img src=x onerror="alert(1)"> **Merge** [x](javascript:alert(1))';
    await answerNeed("req-1", hostile, value);
    expect(request).toHaveBeenCalledWith("operator.respondToRequest", { requestId: "req-1", answer: hostile, via: "in-app" });
  });

  it.each<[string, AnswerFailure, Envelope]>([
    ["no such request", "not-waiting", refused("not_found")],
    ["a request taken back", "not-waiting", refused("already_cancelled")],
    ["a request that timed out", "not-waiting", refused("already_timed_out")],
    ["a request answered already, here, in the bell or on another channel", "already-answered", refused("already_answered")],
    ["a notice, which expects no reply", "not-a-question", refused("not_a_question")],
    ["a handler that failed", "unavailable", { ok: false, payload: { error: "respond_failed", message: "db locked" } }],
    ["a code it does not know", "unavailable", refused("some_new_code")],
    ["an inherited property name posing as a code", "unavailable", refused("constructor")],
    ["a frame that is not ok and says nothing more", "unavailable", { ok: false }],
    ["a frame that is ok with a payload that is not", "already-answered", { ok: true, payload: { ok: false, error: "already_answered" } }],
    ["a frame that is ok with no payload", "unavailable", { ok: true }],
    ["a payload that is ok under a frame that is not", "unavailable", { ok: false, payload: { ok: true } }],
  ])("%s is reported as %s", async (_name, reason, response) => {
    const { value } = deps(response);
    expect(await answerNeed("req-1", "Merge", value)).toEqual({ ok: false, reason });
  });

  it("reports a call that throws, such as a dropped connection, as unavailable, never as an answer", async () => {
    const { value } = deps(new Error("Not connected"));
    expect(await answerNeed("req-1", "Merge", value)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("counts an answer the runtime recorded as answered even when waking the asker failed", async () => {
    const { value } = deps({ ok: true, payload: { ok: true, sourceHandled: false, error: "callback_failed: no session", request: {} } });
    expect(await answerNeed("req-1", "Hold", value)).toEqual({ ok: true, answeredAt: 1234, answer: "Hold" });
  });

  it("gives every failure its own words, and none of them is the runtime's code or text", () => {
    const reasons = Object.keys(ANSWER_FAILURE_WORDS) as AnswerFailure[];
    const words = reasons.map((reason) => ANSWER_FAILURE_WORDS[reason]);
    expect(new Set(words).size).toBe(reasons.length);
    for (const line of words) expect(line).not.toMatch(/_|respond_failed|callback/);
    expect(ANSWER_FAILURE_WORDS["already-answered"]).toBe("This question has been answered already.");
    expect(ANSWER_FAILURE_WORDS["not-waiting"]).toBe("This question is not waiting any more.");
    expect(ANSWER_FAILURE_WORDS.unavailable).toBe("The answer could not be sent. Try again.");
  });

  it("sends nothing for an empty answer or a missing request id", async () => {
    const { request, value } = deps(RECORDED);
    expect(await answerNeed("req-1", "   ", value)).toEqual({ ok: false, reason: "empty" });
    expect(await answerNeed("", "Merge", value)).toEqual({ ok: false, reason: "unavailable" });
    expect(request).not.toHaveBeenCalled();
  });
});
