import { describe, expect, it } from "vitest";
import { isLateFrameOfClosedMessage, type ClosedStreamText } from "@/lib/late-stream-frame";

const closed: ClosedStreamText = { runId: "run-1", text: "Yes. Our plans", reasoning: "Checking the repos" };
const frame = (value: string, lane: "text" | "reasoning" = "text", runId: string | undefined = "run-1") => ({
  runId,
  lane,
  value,
});

describe("isLateFrameOfClosedMessage", () => {
  it("takes a frame that extends the closed text as the closed message's", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and decisions are all in the arc repos now."))).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans"))).toBe(true);
  });

  it("lets a new message's first frame through", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Let me check that."))).toBe(false);
  });

  it("guards the reasoning lane on its own text", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Checking the repos for Dmitry's changes", "reasoning"))).toBe(true);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and more", "reasoning"))).toBe(false);
  });

  it("never touches another run, or a lane the split closed empty", () => {
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and more", "text", "run-2"))).toBe(false);
    expect(isLateFrameOfClosedMessage(closed, frame("Yes. Our plans and more", "text", undefined))).toBe(false);
    expect(isLateFrameOfClosedMessage({ ...closed, text: "" }, frame("Anything at all"))).toBe(false);
    expect(isLateFrameOfClosedMessage(null, frame("Yes. Our plans and more"))).toBe(false);
  });
});
