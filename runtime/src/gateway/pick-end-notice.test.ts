import { describe, expect, it, vi } from "vitest";
import { writePickEndNotice } from "./pick-end-notice.js";

describe("the line that says a chat's named account ended", () => {
  it("is written to the chat with the source its page draws", () => {
    const append = vi.fn(() => ({ ok: true }));
    writePickEndNotice("agent:robin:acp:1", "It no longer applies.", append);
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:robin:acp:1",
        type: "system-notice",
        text: "It no longer applies.",
        data: { source: "account-pools", event: "pick-ended" },
      }),
    );
  });

  it("is not written when no named account ended, and a failed write throws nothing", () => {
    const append = vi.fn(() => {
      throw new Error("disk");
    });
    writePickEndNotice("agent:robin:acp:1", undefined, append);
    expect(append).not.toHaveBeenCalled();
    expect(() => writePickEndNotice("agent:robin:acp:1", "It ended.", append)).not.toThrow();
  });
});
