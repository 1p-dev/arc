import { describe, expect, it } from "vitest";
import { chatProjectMoveMessage, chatsLeavingProject, movedChatKeys } from "./chat-project-move";

describe("chat project move", () => {
  it("reads the moved chats from the gateway's answer", () => {
    expect(movedChatKeys({ ok: true, changed: 2, sessionKeys: ["lead", "helper", 3, ""] })).toEqual([
      "lead",
      "helper",
    ]);
    expect(movedChatKeys(undefined)).toEqual([]);
    expect(movedChatKeys({ ok: true })).toEqual([]);
  });

  it("says nothing about a team when only the picked chat moved", () => {
    expect(chatProjectMoveMessage(["lead"], ["lead"])).toBe("Chat moved to project");
    expect(chatProjectMoveMessage(["a", "b"], ["a", "b"])).toBe("2 chats moved to project");
    expect(chatProjectMoveMessage(["lead"], [])).toBe("Chat moved to project");
  });

  it("names the team chats that moved with the picked one", () => {
    expect(chatProjectMoveMessage(["helper"], ["lead", "helper"])).toBe("Chat and 1 team chat moved to project");
    expect(chatProjectMoveMessage(["lead"], ["lead", "a", "b", "c"])).toBe("Chat and 3 team chats moved to project");
    expect(chatProjectMoveMessage(["x", "y"], ["x", "y", "z"])).toBe("2 chats and 1 team chat moved to project");
  });

  it("clears the picked chats and their teams from the old project's lists", () => {
    expect(chatsLeavingProject(["helper"], ["lead", "helper", "sibling"])).toEqual(["helper", "lead", "sibling"]);
    expect(chatsLeavingProject(["already-there"], [])).toEqual(["already-there"]);
  });
});
