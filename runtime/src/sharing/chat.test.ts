import { describe, expect, it } from "vitest";
import { createMemberShareChat } from "./chat.js";

describe("the member's share chat (D11)", () => {
  it("exists, as an ordinary chat of the agent, with its title before anything is written in it", async () => {
    const order: string[] = [];
    const sessionKey = await createMemberShareChat(
      { agentId: "general", title: "Shareholders' Agreement" },
      {
        ensureTarget: async (key) => {
          order.push(`ensure ${key.replace(/[0-9a-f-]{36}$/, "<uuid>")}`);
          return { sessionKey: key };
        },
        setTitle: async (_key, title) => {
          order.push(`title ${title}`);
        },
      },
    );
    expect(sessionKey).toMatch(/^agent:general:dashboard:[0-9a-f-]{36}$/);
    expect(order).toEqual(["ensure agent:general:dashboard:<uuid>", "title Shareholders' Agreement"]);
  });
});
