import { describe, expect, it } from "vitest";
import { createMemberShareChat } from "./chat.js";

/**
 * The order of the steps. That the steps work together, over the real store
 * and catalogue, is `http/member-join.test.ts` (the second live journey, F3).
 */
describe("the member's share chat (D11)", () => {
  it("is an ordinary chat of the agent: its catalogue row, then its entry, then its title, before anything is written in it", async () => {
    const order: string[] = [];
    const uuid = (key: string) => key.replace(/[0-9a-f-]{36}$/, "<uuid>");
    const sessionKey = await createMemberShareChat(
      { agentId: "general", title: "Shareholders' Agreement" },
      {
        recordExternalUserActivity: async ({ sessionKey: key, agentId }) => {
          order.push(`row ${uuid(key)} ${agentId}`);
          return "now";
        },
        ensureTarget: async (key) => {
          order.push(`ensure ${uuid(key)}`);
          return { sessionKey: key };
        },
        setTitle: async (_key, title) => {
          order.push(`title ${title}`);
        },
      },
    );
    expect(sessionKey).toMatch(/^agent:general:dashboard:[0-9a-f-]{36}$/);
    expect(order).toEqual([
      "row agent:general:dashboard:<uuid> general",
      "ensure agent:general:dashboard:<uuid>",
      "title Shareholders' Agreement",
    ]);
  });
});
