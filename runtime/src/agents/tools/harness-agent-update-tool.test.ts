import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import type { HarnessUpdateDeps } from "../agent-harness/update.js";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, AgentHarnessRow>,
  writes: [] as AgentHarnessRow[],
  announced: [] as string[],
  ended: [] as string[],
  asked: [] as unknown[],
  machines: {
    "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  } as Record<string, MachineRecord>,
}));

vi.mock("../agent-harness/update-deps.js", () => ({
  defaultHarnessUpdateDeps: (): HarnessUpdateDeps => ({
    isTurnFromInside: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () => ({ mcp: { servers: {} } }) as unknown as PlayerOneConfig,
    readMachine: (name) => state.machines[name],
    getHarness: (agentId) => state.rows[agentId],
    setHarness: async (row) => {
      state.writes.push(row);
      state.rows[row.agentId] = row;
    },
    announce: (agentId) => state.announced.push(agentId),
    endSessions: async (agentId) => {
      state.ended.push(agentId);
      return 1;
    },
    askForAccess: async (params) => {
      state.asked.push(params);
      return { ok: true, message: "Asked.", requestId: "req-7", question: "Nova asks", alreadyAsked: false };
    },
  }),
}));

import { createHarnessAgentUpdateTool } from "./harness-agent-update-tool.js";

/**
 * `harness_agent_update`, the agent equivalent of the page's settings: what it
 * advertises, and its answer while a widening on a paired computer waits for
 * the operator's card (Frank's ruling, 21 Nov 2026).
 */

const TURN = {
  sessionKey: "agent:main:main",
  agentId: "main",
  origin: { origin: "operator" as const, passedOn: false },
};

function answerOf(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("harness_agent_update", () => {
  it("advertises mayChange and a reason, not the old reach and readOnly", () => {
    const tool = createHarnessAgentUpdateTool({ sessionKey: "agent:main:main", runId: "run-1" });
    const harness = tool.parameters.properties.harness.properties;
    expect(harness.mayChange.enum).toEqual(["nothing", "folder", "anything"]);
    expect(Object.keys(harness)).not.toContain("reach");
    expect(Object.keys(harness)).not.toContain("readOnly");
    expect(tool.parameters.properties.reason.type).toBe("string");
  });

  // Hostile: a worker widening an agent on a paired computer gets a card and nothing more.
  it("answers pending with the card's request id, having written, announced and ended nothing", async () => {
    state.rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" } };
    const tool = createHarnessAgentUpdateTool({
      sessionKey: "agent:main:main",
      runId: "run-1",
      operatorDeviceTurn: TURN,
    });
    const answer = answerOf(
      await tool.execute("call", { agentId: "robin", harness: { mayChange: "anything" }, reason: "it installs tools" }),
    );
    expect(answer).toMatchObject({
      updated: false,
      status: "pending",
      requestId: "req-7",
      question: "Nova asks",
      message: "Asked.",
      agentId: "robin",
      harness: { machine: "runner-host", mayChange: "folder", reach: "folder", readOnly: false },
      changed: [],
    });
    expect(answer).not.toHaveProperty("alreadyAsked");
    expect(state.writes).toEqual([]);
    expect(state.announced).toEqual([]);
    expect(state.ended).toEqual([]);
    // The asking turn is the tool's own, so the operator-chat check reads its origin.
    expect(state.asked).toEqual([expect.objectContaining({ operatorDeviceTurn: TURN, targetId: "robin" })]);
  });

  it("answers the change it made with mayChange beside the columns", async () => {
    state.rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" } };
    const tool = createHarnessAgentUpdateTool({ sessionKey: "agent:main:main", runId: "run-1" });
    const answer = answerOf(await tool.execute("call", { agentId: "robin", harness: { mayChange: "nothing" } }));
    expect(answer).toMatchObject({
      updated: true,
      changed: ["readOnly"],
      harness: { mayChange: "nothing", readOnly: true },
    });
  });
});
