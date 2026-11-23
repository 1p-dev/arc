import { describe, expect, it } from "vitest";
import { isLateFrameOfClosedMessage, type ClosedStreamText } from "@/lib/late-stream-frame";

const REPLY = "Yes. Our plans and decisions are all in the arc repos now.";
const closed: ClosedStreamText = { runId: "run-1", text: "Yes. Our plans", reasoning: "Checking the repos" };
const durable = [
  { role: "user", content: "are our plans in the arc repos?" },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Checking the repos for anything missed." },
      { type: "text", text: REPLY },
    ],
  },
];
const frame = (value: string, lane: "text" | "reasoning" = "text", runId: string | undefined = "run-1") => ({
  runId,
  lane,
  value,
});

describe("isLateFrameOfClosedMessage", () => {
  it("drops a frame that extends the closed text and is already durable", () => {
    expect(isLateFrameOfClosedMessage(closed, frame(REPLY), durable)).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans"), durable)).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame("Checking the repos for anything missed.", "reasoning"), durable))
      .toBe(true);
  });

  it("draws a new message, even one that starts with the closed text, while its text is not durable", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Let me check that."), durable)).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans changed, so here is the new list."), durable))
      .toBe(false);
  });

  it("guards the reasoning lane on its own text", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and decisions", "reasoning"), durable)).toBe(false);
  });

  it("never touches another run, a lane the split closed empty, or no durable reply", () => {
    expect(isLateFrameOfClosedMessage(closed, frame(REPLY, "text", "run-2"), durable)).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, { runId: undefined, lane: "text", value: REPLY }, durable)).toBe(false);
    expect(isLateFrameOfClosedMessage({ ...closed, text: "" }, frame(REPLY), durable)).toBe(false);
    expect(isLateFrameOfClosedMessage(null, frame(REPLY), durable)).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, frame(REPLY), [durable[0]])).toBe(false);
  });
});
