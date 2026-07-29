import { describeTrashFailures } from "@/lib/trash-notifications";

describe("Trash notifications", () => {
  it("keeps linked-child failures concise and hides raw session keys", () => {
    const description = describeTrashFailures([
      {
        title: "Load the exact tool providers_info, call it once, and report every provider account",
        message: "Linked child chats must be permanently deleted first: agent:claude:acp:child-one, agent:codex:acp:child-two",
      },
      {
        title: "This is an automated acceptance check with a deliberately long generated title",
        message: "Linked child chats must be permanently deleted first: agent:claude:acp:child-three",
      },
    ]);

    expect(description).toContain("Their linked child chats could not be cleared safely.");
    expect(description).not.toContain("agent:");
    expect(description.length).toBeLessThan(220);
  });
});
