import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { followAccountMove } from "./follow-account-move.js";

const row = (over: Partial<SessionEntry> = {}): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  authProfileOverride: "openai:b",
  authProfileOverrideSource: "auto",
  authProfileMove: { from: "openai:a", to: "openai:b", at: 1, cause: "unavailable" },
  ...over,
});
type Run = Parameters<typeof followAccountMove>[0];
const startsOn = (run: Run, entry: SessionEntry | undefined = row()) => {
  followAccountMove(run, () => entry);
  return run.authProfileId;
};

describe("a run handed an account its chat has left", () => {
  it("starts on the one the chat is on now", () => {
    expect(startsOn({ authProfileId: "openai:a", authProfileIdSource: "auto" })).toBe("openai:b");
    expect(startsOn({ authProfileId: "openai:a", allowedProfileIds: ["openai:a", "openai:b"] })).toBe("openai:b");
  });

  it("is left as it is for a picked account, a run with its own model, or a list without the new one", () => {
    expect(startsOn({ authProfileId: "openai:a", authProfileIdSource: "user" })).toBe("openai:a");
    expect(startsOn({ authProfileId: "openai:a", keepSessionAccount: true })).toBe("openai:a");
    expect(startsOn({ authProfileId: "openai:a", allowedProfileIds: ["openai:a"] })).toBe("openai:a");
  });

  it("is left as it is when the chat never left that account, or its row can't be read", () => {
    expect(startsOn({ authProfileId: "openai:c" })).toBe("openai:c");
    expect(startsOn({ authProfileId: "openai:a" }, row({ authProfileMove: undefined }))).toBe("openai:a");
    const run: Run = { authProfileId: "openai:a" };
    followAccountMove(run, () => {
      throw new Error("store fault");
    });
    expect(run.authProfileId).toBe("openai:a");
  });
});
