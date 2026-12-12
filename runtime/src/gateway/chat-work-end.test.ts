import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * What a chat that is no longer a place to work ends (`chat-work-end.ts`): for
 * each chat moved to the Trash, what the ACP manager holds for it and the seat
 * keys made for it; for a removed agent, its own live sessions and those its
 * chats started, at any depth, and the agent's seat keys. The manager's own
 * part, and the processes and key file of a real harness turn, are pinned in
 * `manager.harness-mcp.test.ts` and `extensions/acpx/src/runtime.trash-ends-session.test.ts`.
 */

const hoisted = vi.hoisted(() => ({
  live: [] as string[],
  ended: [] as Array<[string, string]>,
  failFor: new Set<string>(),
  seatSessions: [] as Array<[string, string]>,
  seatAgents: [] as Array<[string, string]>,
  runNoticeSessions: [] as Array<[string, string]>,
}));

vi.mock("../acp/control-plane/manager.js", () => ({
  getAcpSessionManager: () => ({
    liveSessionKeys: () => hoisted.live,
    endSessionWork: (sessionKey: string, why: string) => {
      if (hoisted.failFor.has(sessionKey)) {
        throw new Error("manager failed");
      }
      hoisted.ended.push([sessionKey, why]);
      return undefined;
    },
  }),
}));
vi.mock("../seat-keys/end.js", () => ({
  endSeatKeysOfSession: async (sessionKey: string, reason: string) => {
    hoisted.seatSessions.push([sessionKey, reason]);
    return 0;
  },
  endSeatKeysOfAgent: async (agentId: string, reason: string) => {
    hoisted.seatAgents.push([agentId, reason]);
    return 0;
  },
}));
vi.mock("../run-notice/cancel.js", () => ({
  cancelSessionRunNotices: (sessionKey: string, reason: string) => {
    hoisted.runNoticeSessions.push([sessionKey, reason]);
    return 0;
  },
}));
vi.mock("./session-utils.js", () => ({ loadSessionEntry: () => ({ entry: undefined }) }));

import { endWorkOfGoneChats, endWorkOfRemovedAgent, leadsToAgent } from "./chat-work-end.js";

beforeEach(() => {
  hoisted.live = [];
  hoisted.ended.length = 0;
  hoisted.failFor.clear();
  hoisted.seatSessions.length = 0;
  hoisted.seatAgents.length = 0;
  hoisted.runNoticeSessions.length = 0;
});

const leads: Record<string, string> = {
  "agent:claude:acp:under-pip": "agent:pip:roll118-hb",
  "agent:claude:acp:under-main": "agent:main:main",
  "agent:claude:acp:deep": "agent:main:subagent:helper",
  "agent:main:subagent:helper": "agent:pip:planning",
  "agent:claude:acp:loop-a": "agent:claude:acp:loop-b",
  "agent:claude:acp:loop-b": "agent:claude:acp:loop-a",
};
const readLead = (sessionKey: string) => leads[sessionKey];

describe("chats that are no longer a place to work", () => {
  it("end each moved chat's harness work and seat keys, once per chat, and one that fails does not stop the rest", async () => {
    hoisted.failFor.add("agent:claude:acp:one");
    await endWorkOfGoneChats(["agent:claude:acp:one", " agent:claude:acp:two ", "agent:claude:acp:two", ""], "trashed");

    expect(hoisted.ended).toEqual([["agent:claude:acp:two", "trashed"]]);
    expect(hoisted.seatSessions).toEqual([
      ["agent:claude:acp:one", "session-gone"],
      ["agent:claude:acp:two", "session-gone"],
    ]);
    expect(hoisted.runNoticeSessions).toEqual([
      ["agent:claude:acp:one", "run_terminated"],
      ["agent:claude:acp:two", "run_terminated"],
    ]);
  });

  it("end, for a removed agent, its own live sessions and those its chats started at any depth, and its seat keys", async () => {
    hoisted.live = [
      "agent:pip:roll118-hb",
      "agent:claude:acp:under-pip",
      "agent:claude:acp:under-main",
      "agent:claude:acp:deep",
    ];

    const ended = await endWorkOfRemovedAgent("pip", readLead);

    expect(ended).toEqual(["agent:pip:roll118-hb", "agent:claude:acp:under-pip", "agent:claude:acp:deep"]);
    expect(hoisted.ended.map(([, why]) => why)).toEqual(["agent-removed", "agent-removed", "agent-removed"]);
    expect(hoisted.seatAgents).toEqual([["pip", "agent-not-local"]]);
  });

  it("stop a lead walk at a loop or the lineage depth, and never claim a session for an agent it does not lead to", () => {
    expect(leadsToAgent("agent:claude:acp:loop-a", "pip", readLead)).toBe(false);
    const chain = (depth: number) => (key: string) => {
      const step = Number(key.split(":").pop());
      return step < depth ? `agent:main:subagent:${step + 1}` : "agent:pip:top";
    };
    expect(leadsToAgent("agent:main:subagent:0", "pip", chain(3))).toBe(true);
    expect(leadsToAgent("agent:main:subagent:0", "pip", chain(50))).toBe(false);
  });
});
