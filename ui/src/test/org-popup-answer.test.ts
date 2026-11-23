import { describe, expect, it, vi } from "vitest";
import { answerQuestion, answerText, answerWithText, type AnswerDeps } from "@/components/org-popup/answer-question";
import { ARCM, waiting } from "./org-popup-fixtures";

function deps(items: unknown, send: Partial<{ ok: boolean }> = { ok: true }) {
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    void params;
    if (method === "arc.waiting") return items === "refused" ? { ok: false, error: { message: "no" } } : { ok: true, payload: { ok: true, items } };
    return send.ok ? { ok: true, payload: {} } : { ok: false, error: { message: "gateway down" } };
  });
  const value: AnswerDeps = { request, now: () => 1234, newKey: () => "key-1" };
  return { request, value };
}

const IN = { taskId: "T-1", label: "Merge", sessionKey: ARCM };

describe("answerQuestion", () => {
  it("sends the answer to the asking chat as an ordinary message, with the task id in the text", async () => {
    const { request, value } = deps([waiting()]);
    const result = await answerQuestion(IN, value);
    expect(result).toEqual({ ok: true, answeredAt: 1234, answer: "Merge" });
    expect(request).toHaveBeenLastCalledWith("chat.send", {
      sessionKey: ARCM,
      message: 'Answer to "Waits on Frank: merge #178": Merge [task T-1]',
      idempotencyKey: "key-1",
    });
  });

  it("refuses a label that is not one of the entry's options, and sends nothing", async () => {
    const { request, value } = deps([waiting()]);
    expect(await answerQuestion({ ...IN, label: "Delete everything" }, value)).toEqual({ ok: false, reason: "not-an-option" });
    expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it("refuses an entry that no longer waits", async () => {
    const { request, value } = deps([]);
    expect(await answerQuestion(IN, value)).toEqual({ ok: false, reason: "not-waiting" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses another chat's question: the task and the asking session must both match", async () => {
    const { value } = deps([waiting({ sessionKey: "agent:other:chat:x" })]);
    expect(await answerQuestion(IN, value)).toEqual({ ok: false, reason: "not-waiting" });
  });

  it("never sends a one-tap answer to a hard-to-undo question, whatever the view offered", async () => {
    for (const urgency of ["major", "emergency"] as const) {
      const { request, value } = deps([waiting({ urgency })]);
      expect(await answerQuestion(IN, value)).toEqual({ ok: false, reason: "answer-in-chat" });
      expect(await answerWithText({ taskId: "T-1", sessionKey: ARCM, text: "Merge" }, value)).toEqual({ ok: false, reason: "answer-in-chat" });
      expect(request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
    }
  });

  it("says unavailable, with the gateway's words, when the read or the send fails", async () => {
    expect(await answerQuestion(IN, deps("refused").value)).toMatchObject({ ok: false, reason: "unavailable" });
    expect(await answerQuestion(IN, deps([waiting()], { ok: false }).value)).toEqual({ ok: false, reason: "unavailable", message: "gateway down" });
    const throwing: AnswerDeps = { request: async () => { throw new Error("socket closed"); }, now: () => 1, newKey: () => "k" };
    expect(await answerQuestion(IN, throwing)).toEqual({ ok: false, reason: "unavailable", message: "socket closed" });
  });

  it("answers in the person's own words to a question that still waits, and ignores an empty answer", async () => {
    const { request, value } = deps([waiting({ options: undefined })]);
    expect(await answerWithText({ taskId: "T-1", sessionKey: ARCM, text: "  Merge after lunch " }, value)).toMatchObject({ ok: true, answer: "Merge after lunch" });
    expect(request).toHaveBeenLastCalledWith("chat.send", expect.objectContaining({ message: 'Answer to "Waits on Frank: merge #178": Merge after lunch [task T-1]' }));
    expect(await answerWithText({ taskId: "T-1", sessionKey: ARCM, text: "   " }, value)).toMatchObject({ ok: false });
  });

  it("words the prefill for 'Answer in the chat' exactly as the one-tap answer, without the task id", () => {
    expect(answerText("Waits on Frank: merge #178", "Merge")).toBe('Answer to "Waits on Frank: merge #178": Merge');
  });
});
