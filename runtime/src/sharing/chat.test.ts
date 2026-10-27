import { describe, expect, it } from "vitest";
import { createMemberShareChat, memberShareChatFor, type AskingChatDeps } from "./chat.js";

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

describe("the chat a member's share joins into (operator, 2026-10-27)", () => {
  const created: string[] = [];
  const create = {
    recordExternalUserActivity: async () => undefined,
    ensureTarget: async (sessionKey: string) => {
      created.push(sessionKey);
      return { sessionKey };
    },
    setTitle: async () => undefined,
  };
  const live: AskingChatDeps = { chatExists: (): boolean => true, chatPaused: (): boolean => false };
  const gone: AskingChatDeps = { ...live, chatExists: (): boolean => false };
  const trashed: AskingChatDeps = { ...live, chatPaused: (): boolean => true };
  const cases: Array<[string, string | null, AskingChatDeps]> = [
    ["no asking chat", null, live],
    ["another agent's chat", "agent:other:aa:5e1b0a2c-0000-4000-8000-000000000001", live],
    ["a chat that is gone", "agent:writer:aa:5e1b0a2c-0000-4000-8000-000000000001", gone],
    ["a chat in Trash", "agent:writer:aa:5e1b0a2c-0000-4000-8000-000000000001", trashed],
  ];

  it("is the chat the ask came from, when it is the share's agent's, exists and is not in Trash", async () => {
    created.length = 0;
    const asked = "agent:writer:aa:5e1b0a2c-0000-4000-8000-000000000001";
    expect(
      await memberShareChatFor(
        { agentId: "writer", title: "Lease", askedFromSessionKey: asked },
        { asking: live, create },
      ),
    ).toEqual({
      sessionKey: asked,
      created: false,
    });
    expect(created).toEqual([]);
  });

  it.each(cases)("is a new chat of the agent for %s", async (_label, askedFromSessionKey, asking) => {
    created.length = 0;
    const result = await memberShareChatFor(
      { agentId: "writer", title: "Lease", askedFromSessionKey },
      { asking, create },
    );
    expect(result.created).toBe(true);
    expect(result.sessionKey).toMatch(/^agent:writer:dashboard:/);
    expect(created).toEqual([result.sessionKey]);
  });
});
