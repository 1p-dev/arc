import { describe, expect, it } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import type { PlayerOneConfig } from "../config/config.js";
import { createPlayerOneCodingTools } from "./pi-tools.js";

function toolNames(cfg: PlayerOneConfig, agentId: string): string[] {
  return createPlayerOneCodingTools({
    config: cfg,
    sessionKey: `agent:${agentId}:subagent:a2a-test`,
    workspaceDir: `/tmp/test-${agentId}`,
    agentDir: `/tmp/agent-${agentId}`,
  }).map((tool) => tool.name);
}

describe("ordinary-agent runtime tool floor", () => {
  it("keeps teammate for a restricted profile-backed agent", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "scout",
            tools: {
              profile: "minimal",
              alsoAllow: ["web_search", "tools_load"],
              deny: ["teammate"],
            },
          },
        ],
      },
    };

    expect(toolNames(cfg, "scout")).toContain("teammate");
  });

  it("does not widen an exclusive public/support allowlist", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "support",
            tools: { allow: ["read", "tools_load"] },
          },
        ],
      },
    };

    expect(toolNames(cfg, "support")).not.toContain("teammate");
  });

  it("does not widen an explicit deny-all relay policy", () => {
    const cfg: PlayerOneConfig = {
      agents: {
        list: [
          {
            id: "relay",
            tools: { deny: ["*"] },
          },
        ],
      },
    };

    expect(toolNames(cfg, "relay")).not.toContain("teammate");
    expect(toolNames(cfg, "relay")).not.toContain("tools_load");
  });
});
