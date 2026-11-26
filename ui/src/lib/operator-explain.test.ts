import { describe, expect, it, vi } from "vitest";
import { explainRequest } from "./operator-explain";

// Frank, 26 Nov 2026: "Explain more" on every card. Not an answer: one call, operator.explainRequest.
describe("asking the chat behind a question to explain it", () => {
  it("sends the request's id, and says it was asked, also for a press within the minute that wrote nothing", async () => {
    const request = vi.fn(async () => ({ ok: true, payload: { ok: true, explained: false } }));
    expect(await explainRequest("req-1", request)).toEqual({ ok: true });
    expect(request).toHaveBeenCalledWith("operator.explainRequest", { requestId: "req-1" });
  });

  it.each([
    ["not_found", "not-waiting"],
    ["already_answered", "not-waiting"],
    ["already_timed_out", "not-waiting"],
    ["no_chat", "no-chat"],
    ["not_a_question", "no-chat"],
    ["something_new", "unavailable"],
  ])("maps the runtime's %s to %s", async (error, reason) => {
    const request = vi.fn(async () => ({ ok: false, payload: { ok: false, error } }));
    expect(await explainRequest("req-1", request)).toEqual({ ok: false, reason });
  });

  it("never throws: a failed call, or none to make, is unavailable", async () => {
    const request = vi.fn(async () => {
      throw new Error("socket closed");
    });
    expect(await explainRequest("req-1", request)).toEqual({ ok: false, reason: "unavailable" });
    expect(await explainRequest("", request)).toEqual({ ok: false, reason: "unavailable" });
  });
});
