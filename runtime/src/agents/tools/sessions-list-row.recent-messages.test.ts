import { describe, expect, it } from "vitest";
import { attachRecentMessages } from "./sessions-list-row.js";

type Targets = Parameters<typeof attachRecentMessages>[0]["targets"];

describe("a chat's last messages in sessions_list", () => {
  it.each([false, true])("leave out why a contact's message failed, public chat: %s", async (publicChat) => {
    const entry = (text: string, data: Record<string, unknown>) => ({
      role: "user",
      content: `[system] ${text}`,
      __playerOne: { kind: "system", system: { type: "rate-limit", data } },
    });
    const targets = [{ row: {}, resolvedKey: "agent:main:telegram:direct:7", publicChat }] as unknown as Targets;
    await attachRecentMessages({
      targets,
      messageLimit: 5,
      callGateway: (async () => ({
        messages: [{ role: "user", content: "hello" }, entry("for the owner", { cardOnly: true }), entry("shown", {})],
      })) as never,
    });
    const given = JSON.stringify(targets[0]?.row.messages);
    expect(given).toContain("hello");
    expect(given).toContain("shown");
    expect(given).not.toContain("for the owner");
  });
});
