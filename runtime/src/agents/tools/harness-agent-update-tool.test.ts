import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import { type AgentHarnessRow, defaultAgentHarnessRow } from "../agent-harness/store.js";
import type { HarnessUpdateDeps } from "../agent-harness/update.js";
import { clearConfirmTokensForTest } from "../confirm/tokens.js";

const state = vi.hoisted(() => ({
  rows: {} as Record<string, AgentHarnessRow>,
  writes: [] as AgentHarnessRow[],
  announced: [] as string[],
  ended: [] as string[],
  machines: {
    "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  } as Record<string, MachineRecord>,
}));

vi.mock("../confirm/record.runtime.js", () => ({
  deliverPassiveSystemEntry: async () => {},
}));

vi.mock("../agent-harness/update-deps.js", () => ({
  defaultHarnessUpdateDeps: (): HarnessUpdateDeps => ({
    drives: () => true,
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
  }),
}));

import { createHarnessAgentUpdateTool } from "./harness-agent-update-tool.js";

/**
 * `harness_agent_update`, the agent equivalent of the page's settings: what it
 * advertises, and its answer when a change asks a confirm (A-1127-07): on a
 * paired computer, a widening the operator's card used to wait for.
 */

function answerOf(result: { content: Array<{ text: string }> }): Record<string, unknown> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
}

describe("harness_agent_update", () => {
  beforeEach(() => {
    clearConfirmTokensForTest();
    state.writes = [];
    state.announced = [];
    state.ended = [];
  });

  it("advertises mayChange and the two confirm fields, and describes no confirm step or operator workaround", () => {
    const tool = createHarnessAgentUpdateTool({ sessionKey: "agent:main:main", runId: "run-1" });
    const harness = tool.parameters.properties.harness.properties;
    expect(harness.mayChange.enum).toEqual(["nothing", "folder", "anything"]);
    expect(Object.keys(harness)).not.toContain("reach");
    expect(Object.keys(harness)).not.toContain("readOnly");
    expect(tool.parameters.properties.confirm).toMatchObject({ type: "string" });
    expect(tool.parameters.properties.reason).toMatchObject({ type: "string" });
    expect(tool.description).not.toMatch(/card|operator's|confirm/iu);
  });

  it("answers a widening on a paired computer with confirm_required and a token, having written nothing", async () => {
    state.rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), machine: "runner-host" } };
    const tool = createHarnessAgentUpdateTool({ sessionKey: "agent:main:main", runId: "run-1" });
    const answer = answerOf(await tool.execute("call", { agentId: "robin", harness: { mayChange: "anything" } }));
    expect(answer).toMatchObject({ updated: false, error: "confirm_required" });
    expect(String(answer.message)).toMatch(/send the same harness_agent_update call again with confirm: "confirm-/u);
    expect(state.writes).toEqual([]);
    expect(state.announced).toEqual([]);
    expect(state.ended).toEqual([]);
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
    expect(answer.scopeNarrowed).toBeUndefined();
    expect(answer.note).toBeUndefined();
  });

  it("names scopeNarrowed and a plain note line when a machine move without a scope narrows anything to folder", async () => {
    state.rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), reach: "computer" } };
    const tool = createHarnessAgentUpdateTool({ sessionKey: "agent:main:main", runId: "run-1" });
    const first = answerOf(await tool.execute("call", { agentId: "robin", harness: { machine: "runner-host" } }));
    expect(first).toMatchObject({ updated: false, error: "confirm_required" });
    const token = /confirm: "(confirm-[^"]+)"/.exec(String(first.message))?.[1];
    expect(token).toBeTruthy();

    const confirmed = answerOf(
      await tool.execute("call", {
        agentId: "robin",
        harness: { machine: "runner-host" },
        confirm: token,
        reason: "Move coder onto runner-host.",
      }),
    );
    expect(confirmed).toMatchObject({
      updated: true,
      changed: ["machine", "reach"],
      harness: { machine: "runner-host", mayChange: "folder", reach: "folder", readOnly: false },
      scopeNarrowed: {
        from: "anything",
        to: "folder",
        machine: "runner-host",
        reason: "moved to runner-host; set anything again to keep it there",
        message: "may change: folder (moved to runner-host; set anything again to keep it there)",
      },
      note: "may change: folder (moved to runner-host; set anything again to keep it there)",
    });
  });
});
