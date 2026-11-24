import { describe, expect, it } from "vitest";
import { closeStreamText, isLateFrameOfClosedMessage } from "@/lib/late-stream-frame";

const REPLY = "Yes. Our plans and decisions are all in the arc repos now.";
const THINKING = "Checking the repos for anything missed.";
const rows = [
  { role: "user" as const, content: "are our plans in the arc repos?" },
  {
    role: "assistant" as const,
    content: [
      { type: "thinking", thinking: THINKING },
      { type: "text", text: REPLY },
    ],
  },
];
const closed = closeStreamText("run-1", { text: "Yes. Our plans", reasoning: "Checking the repos" }, rows);
const frame = (value: string, lane: "text" | "reasoning" = "text", runId: string | undefined = "run-1") => ({
  runId,
  lane,
  value,
});

describe("isLateFrameOfClosedMessage", () => {
  it("drops a frame that extends the closed text and is no more than the closed message's row", () => {
    expect(isLateFrameOfClosedMessage(closed, frame(REPLY))).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and decisions"))).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame(THINKING, "reasoning"))).toBe(true);
  });

  it("draws a new message, even one that starts with the closed text, once it says more than the closed reply", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Let me check that."))).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans changed, so here is the new list."))).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, frame(`${REPLY} And one more thing.`))).toBe(false);
  });

  it("guards the reasoning lane on its own text", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and decisions", "reasoning"))).toBe(false);
  });

  it("never touches another run, a lane the split closed empty, or a split with no durable reply", () => {
    expect(isLateFrameOfClosedMessage(closed, frame(REPLY, "text", "run-2"))).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, { runId: undefined, lane: "text", value: REPLY })).toBe(false);
    expect(isLateFrameOfClosedMessage({ ...closed, overlay: { ...closed.overlay, text: "" } }, frame(REPLY))).toBe(false);
    expect(isLateFrameOfClosedMessage(null, frame(REPLY))).toBe(false);
    const noReply = closeStreamText("run-1", { text: "Yes. Our plans", reasoning: "" }, [rows[0]]);
    expect(isLateFrameOfClosedMessage(noReply, frame(REPLY))).toBe(false);
  });

  // The partial review of #189 (P3): matching against any assistant row in the chat held back a new reply whose text
  // an earlier reply happened to contain, so it streamed invisibly until its row landed.
  it("compares with the closed message's row only, never an earlier reply that contains the frame", () => {
    const earlier = { role: "assistant" as const, content: [{ type: "text", text: "OK, done. OK, and the next one." }] };
    const shortClosed = closeStreamText("run-1", { text: "OK", reasoning: "" }, [
      earlier,
      { role: "user" as const, content: "and now?" },
      { role: "assistant" as const, content: [{ type: "text", text: "OK" }] },
    ]);
    // A new message of the same run that grows past the closed "OK" is drawn, though the earlier reply contains it.
    expect(isLateFrameOfClosedMessage(shortClosed, frame("OK, done."))).toBe(false);
    // The closed message's own late frame is still dropped.
    expect(isLateFrameOfClosedMessage(shortClosed, frame("OK"))).toBe(true);
  });

  it("takes the closed message's row as the last assistant row before the interruption", () => {
    const later = closeStreamText("run-1", { text: "Yes", reasoning: "" }, [
      rows[1],
      { role: "toolResult" as const, content: [{ type: "text", text: "result" }] },
    ]);
    expect(later.durable.text).toBe(REPLY);
    expect(later.durable.reasoning).toBe(THINKING);
  });
});
