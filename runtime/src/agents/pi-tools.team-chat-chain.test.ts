import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { TEAM_CHAT_MAX_CAUSAL_HOPS } from "../sessions/team-chat.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";

describe("coding-tool team-chat causal context", () => {
  it("carries the current chain into the real agent-chat runtime", async () => {
    const tool = createPlayerOneCodingTools({
      sessionKey: "agent:main:main",
      config: { tools: { sessions: { visibility: "all" } } } as PlayerOneConfig,
      teamChatChain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
    }).find((candidate) => candidate.name === "oc_agent_chat");

    expect(tool).toBeDefined();
    const result = await tool?.execute("call-chain-limit", {
      action: "send",
      agentId: "researcher",
      message: "This would continue the chain",
    });

    expect(result?.details).toMatchObject({
      status: "error",
      code: "team_chat_causal_hop_limit",
      chain: { id: "chain-1", hop: TEAM_CHAT_MAX_CAUSAL_HOPS },
      maxHops: TEAM_CHAT_MAX_CAUSAL_HOPS,
      hopsRemaining: 0,
    });
  });
});
