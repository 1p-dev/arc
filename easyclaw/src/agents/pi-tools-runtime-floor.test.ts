import { describe, expect, it } from "vitest";
import "./test-helpers/fast-coding-tools.js";
import type { OpenClawConfig } from "../config/config.js";
import { createOpenClawCodingTools } from "./pi-tools.js";

function toolNames(cfg: OpenClawConfig, agentId: string): string[] {
  return createOpenClawCodingTools({
    config: cfg,
    sessionKey: `agent:${agentId}:subagent:a2a-test`,
    workspaceDir: `/tmp/test-${agentId}`,
    agentDir: `/tmp/agent-${agentId}`,
  }).map((tool) => tool.name);
}

describe("ordinary-agent runtime tool floor", () => {
  it("keeps teammate for a restricted profile-backed agent", () => {
    const cfg: OpenClawConfig = {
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
    const cfg: OpenClawConfig = {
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
    const cfg: OpenClawConfig = {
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
