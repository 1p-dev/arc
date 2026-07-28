import { describe, expect, it, vi } from "vitest";

import { resolveChatTrashSelectionRoots } from "@/lib/chat-trash";

describe("resolveChatTrashSelectionRoots", () => {
  it("collapses a selected child beneath its selected parent", async () => {
    const parentKey = "agent:main:aa:parent";
    const childKey = "agent:worker:subagent:child";
    const gateway = {
      request: vi.fn(async (_method: string, params: { key: string }) => {
        if (params.key === parentKey) {
          return {
            ok: true,
            payload: {
              activeKey: parentKey,
              members: [
                {
                  key: parentKey,
                  sessionId: "parent-id",
                  childKeys: [childKey],
                  displayName: "Parent",
                },
                {
                  key: childKey,
                  sessionId: "child-id",
                  parentKey,
                  parentRelation: "spawnedBy",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          payload: {
            activeKey: childKey,
            members: [{
              key: childKey,
              sessionId: "child-id",
              parentKey,
              parentRelation: "spawnedBy",
            }],
          },
        };
      }),
    };

    await expect(resolveChatTrashSelectionRoots(gateway as never, [
      { sessionKey: parentKey, sessionId: "parent-id", title: "Parent" },
      { sessionKey: childKey, sessionId: "child-id", title: "Child" },
    ])).resolves.toEqual([{
      sessionKey: parentKey,
      sessionId: "parent-id",
      agentId: undefined,
      title: "Parent",
      selectedKeys: [parentKey, childKey],
    }]);
  });
});
