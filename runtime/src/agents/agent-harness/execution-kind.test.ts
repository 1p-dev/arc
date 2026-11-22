import { afterEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { readHarnessAgentIds, registeredExecutionKind } from "./execution-kind.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

/**
 * A harness agent is `acp` in the roster because its row says so; a row never
 * makes a remote agent, or one of a kind this build cannot read, local.
 */

afterEach(() => {
  closePlayerOneDb();
});

describe("a registration's execution kind with its harness row", () => {
  it("is acp for a harness agent whose registration declares the local kind", () => {
    expect(registeredExecutionKind(undefined, true)).toBe("acp");
    expect(registeredExecutionKind({ type: "embedded" }, true)).toBe("acp");
    expect(registeredExecutionKind(undefined, false)).toBe("embedded");
  });

  it("keeps what any other registration declares", () => {
    expect(registeredExecutionKind({ type: "a2a" }, true)).toBe("a2a");
    expect(registeredExecutionKind({ type: "acp" }, false)).toBe("acp");
    expect(registeredExecutionKind({ type: "warp-drive" }, true)).toBeNull();
  });

  it("lists every harness agent, and none while the rows cannot be read", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    await setAgentHarness(defaultAgentHarnessRow("Quill", "codex"));
    expect([...readHarnessAgentIds()].toSorted()).toEqual(["quill", "robin"]);
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    expect(readHarnessAgentIds().size).toBe(0);
  });
});

// Lane K's agent page reads the roster's harness block for every agent, so it carries what the agent may change,
// and the block still fits the wire schema `agents.list` answers by (which takes no field it does not name).
describe("the roster's harness view", () => {
  it("carries mayChange, read through the scope mapping, and fits the agents.list schema", async () => {
    const { Value } = await import("@sinclair/typebox/value");
    const { AgentsListResultSchema } = await import("../../gateway/protocol/schema/agents-models-skills.js");
    const { rosterHarnessOf } = await import("./execution-kind.js");
    const row = { ...defaultAgentHarnessRow("robin", "claude"), machine: "studio" };
    for (const [settings, mayChange] of [
      [{ reach: "folder", readOnly: true }, "nothing"],
      [{ reach: "folder", readOnly: false }, "folder"],
      [{ reach: "computer", readOnly: false }, "anything"],
    ] as const) {
      const view = rosterHarnessOf({ ...row, ...settings });
      expect(view.mayChange).toBe(mayChange);
      const listed = {
        defaultId: "main",
        mainKey: "main",
        scope: "per-sender",
        agents: [{ id: "robin", harness: view }],
      };
      expect(
        Value.Check(AgentsListResultSchema, listed),
        JSON.stringify([...Value.Errors(AgentsListResultSchema, listed)]),
      ).toBe(true);
    }
  });
});
