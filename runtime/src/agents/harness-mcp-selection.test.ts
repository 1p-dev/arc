/**
 * Which MCP servers a harness agent is given (`harness-mcp-selection.ts`): a
 * selection from the registry, kept on its `agent_harness` row, refused whole
 * when any of it is not a server it can be given.
 */

import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import type { AgentHarnessRow } from "./agent-harness/store.js";
import { readHarnessAgentMcpServers, selectHarnessAgentMcpServers } from "./harness-mcp-selection.js";

const ROBIN: AgentHarnessRow = {
  agentId: "robin",
  harness: "claude",
  machine: null,
  account: "arc",
  reach: "folder",
  readOnly: false,
  model: null,
  models: [],
  mcpServers: ["github"],
  effort: null,
  modelSetBy: null,
  routingProfile: null,
};

const cfg = {
  mcp: {
    servers: {
      github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
      linear: { url: "https://mcp.linear.app/mcp" },
      leaky: { command: "npx", args: ["--token", "vault:{11111111-2222-4333-8444-555555555555}"] },
    },
  },
} as unknown as PlayerOneConfig;

function store(rows: Record<string, AgentHarnessRow>) {
  const setHarness = vi.fn(async (row: AgentHarnessRow) => {
    rows[row.agentId] = row;
  });
  return { getHarness: (agentId: string) => rows[agentId], setHarness };
}

describe("a harness agent's MCP servers", () => {
  it("are read from its row, and none for an agent that is no harness agent", () => {
    const deps = store({ robin: ROBIN });
    expect(readHarnessAgentMcpServers("robin", deps)).toEqual(["github"]);
    expect(readHarnessAgentMcpServers("main", deps)).toEqual([]);
  });

  it("are set to exactly the servers named, in order, each once, the rest of its row kept", async () => {
    const deps = store({ robin: ROBIN });
    const answer = await selectHarnessAgentMcpServers(
      { agentId: "robin", names: ["linear", "github", "linear"], cfg },
      deps,
    );
    expect(answer).toMatchObject({ ok: true, agentId: "robin" });
    expect(deps.setHarness).toHaveBeenCalledWith({ ...ROBIN, mcpServers: ["linear", "github"] });
  });

  it("are refused whole, and nothing written, for a name not in the registry or a server that would leak a key", async () => {
    for (const names of [["github", "nope"], ["leaky"]]) {
      const deps = store({ robin: ROBIN });
      const answer = await selectHarnessAgentMcpServers({ agentId: "robin", names, cfg }, deps);
      expect(answer).toMatchObject({ ok: false, reason: "invalid_selection" });
      expect(deps.setHarness).not.toHaveBeenCalled();
    }
  });

  it("are refused for an agent that is no harness agent", async () => {
    const deps = store({});
    expect(await selectHarnessAgentMcpServers({ agentId: "main", names: ["github"], cfg }, deps)).toMatchObject({
      ok: false,
      reason: "not_a_harness_agent",
    });
    expect(deps.setHarness).not.toHaveBeenCalled();
  });

  it("may be emptied, leaving it Arc's own MCP alone", async () => {
    const deps = store({ robin: ROBIN });
    expect((await selectHarnessAgentMcpServers({ agentId: "robin", names: [], cfg }, deps)).ok).toBe(true);
    expect(deps.setHarness).toHaveBeenCalledWith({ ...ROBIN, mcpServers: [] });
  });
});
