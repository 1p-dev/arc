import { beforeEach, describe, expect, it } from "vitest";
import {
  __testing,
  decideTeamChatReplyGuidance,
  resolveTeamChatReplyGuidanceClass,
} from "./reply-guidance.js";

describe("team-chat reply guidance cadence", () => {
  beforeEach(() => __testing.reset());

  it("attaches on the first and every fifth teammate turn per recipient", () => {
    const decisions = Array.from({ length: 10 }, () =>
      decideTeamChatReplyGuidance({
        threadId: "thread-a",
        threadKind: "explicit",
        recipientSessionKey: "agent:general:main",
      }),
    );

    expect(decisions).toEqual([true, false, false, false, true, false, false, false, false, true]);
  });

  it("keeps recipients independent", () => {
    expect(
      decideTeamChatReplyGuidance({
        threadId: "thread-a",
        threadKind: "pair",
        recipientSessionKey: "agent:general:main",
      }),
    ).toBe(true);
    expect(
      decideTeamChatReplyGuidance({
        threadId: "thread-a",
        threadKind: "pair",
        recipientSessionKey: "agent:main:main",
      }),
    ).toBe(true);
  });

  it("selects chat-class policies programmatically", () => {
    expect(resolveTeamChatReplyGuidanceClass({ threadId: "a", threadKind: "pair" })).toBe("pair");
    expect(resolveTeamChatReplyGuidanceClass({ threadId: "a", threadKind: "explicit" })).toBe(
      "explicit",
    );
    expect(
      resolveTeamChatReplyGuidanceClass({
        threadId: "a",
        threadKind: "explicit",
        jobId: "job-a",
        taskId: "task-a",
      }),
    ).toBe("job-task");
  });
});
