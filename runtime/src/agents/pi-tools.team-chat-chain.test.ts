import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { __testing as turnChainTesting, recordTeamChatStart } from "../sessions/team-chat-turn-chain.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../sessions/team-chat.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";

afterEach(() => {
  turnChainTesting.reset();
});

describe("coding-tool team-chat causal context", () => {
  it("carries the current chain into the real agent-chat runtime", async () => {
    for (let i = 1; i <= TEAM_CHAT_MAX_CAUSAL_HOPS; i++) {
      recordTeamChatStart("agent:main:main", `agent:researcher:subagent:prior-${i}`);
    }
    const tool = createPlayerOneCodingTools({
      sessionKey: "agent:main:main",
      config: { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig,
      teamChatChain: { id: "chain-1", hop: 7 },
    }).find((candidate) => candidate.name === "oc_agent_chat");

    expect(tool).toBeDefined();
    const result = await tool?.execute("call-chain-limit", {
      action: "start",
      agentId: "researcher",
      message: "This would exceed the start limit",
    });

    expect(result?.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      chain: { id: "chain-1", hop: 7 },
      maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      hopsRemaining: 0,
    });
  });
});
