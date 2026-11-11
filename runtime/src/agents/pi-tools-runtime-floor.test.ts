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

  // The policy creation stores for the coding profile (agent-profiles/table.ts,
  // `inPlaceOf`): the send-only form granted by name, teammate denied. Through
  // the real pipeline, because the floor is only as good as the list it leaves.
  it("keeps teammate_send, and nothing of teammate, for a policy that holds it in teammate's place, under a subagent allowlist too", () => {
    const coder: NonNullable<NonNullable<PlayerOneConfig["agents"]>["list"]>[number] = {
      id: "coder",
      tools: { profile: "coding", alsoAllow: ["tools_load", "teammate_send"], deny: ["teammate"] },
    };
    const open = toolNames({ agents: { list: [coder] } }, "coder");
    expect(open).toContain("teammate_send");
    expect(open).not.toContain("teammate");

    // An instance allowlist for subagent sessions that does not name the tool.
    // Without teammate_send on the floor the pipeline drops it here, the
    // agent's own deny has dropped teammate, and the worker can answer nobody.
    const narrowed = toolNames(
      { agents: { list: [coder] }, tools: { subagents: { tools: { allow: ["read"] } } } },
      "coder",
    );
    expect(narrowed).toContain("teammate_send");
    expect(narrowed).not.toContain("teammate");
    // THE CONTROL: that allowlist is in force, so the floor is what kept it.
    expect(narrowed.length).toBeLessThan(open.length);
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
