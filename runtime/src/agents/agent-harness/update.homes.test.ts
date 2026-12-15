import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import type { HarnessCreator } from "./creation.js";
import { rosterHarnessOf } from "./execution-kind.js";
import { defaultAgentHarnessRow, type AgentHarnessRow } from "./store.js";
import { type HarnessUpdateDeps, updateHarnessAgent } from "./update.js";

/**
 * Setting the home an own-sign-in harness agent's CLI runs in on its paired computer (T-1215): the operator's to set,
 * only for a harness on its own sign-in with a paired computer, never on Windows. A change ends its sessions so the next
 * turn starts in the new home.
 */

const OPERATOR: HarnessCreator = { kind: "operator" };
const AGENT: HarnessCreator = { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" };
const MACHINES: Record<string, MachineRecord> = {
  workstation1: { name: "workstation1", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  winbox: { name: "winbox", kind: "sidekick", nodeId: "node-win", setup: [], notes: "" },
};

function deps(rows: Record<string, AgentHarnessRow>, overrides: Partial<HarnessUpdateDeps> = {}) {
  const writes: AgentHarnessRow[] = [];
  const endSessions = vi.fn(async (_agentId: string, _reason: string) => 1);
  const using: HarnessUpdateDeps = {
    drives: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () => ({}) as unknown as PlayerOneConfig,
    readMachine: (name) => MACHINES[name],
    getHarness: (agentId) => rows[agentId],
    setHarness: async (row) => {
      writes.push(row);
      rows[row.agentId] = row;
    },
    announce: () => {},
    endSessions,
    pinGate: { refusal: () => null, spend: () => true },
    ...overrides,
  };
  return { using, writes, endSessions };
}

function agy(overrides: Partial<AgentHarnessRow> = {}): Record<string, AgentHarnessRow> {
  return {
    robin: { ...defaultAgentHarnessRow("robin", "antigravity"), machine: "workstation1", ...overrides },
  };
}

async function change(
  patch: unknown,
  rows = agy(),
  editor: HarnessCreator = OPERATOR,
  extra: Partial<HarnessUpdateDeps> = {},
) {
  const made = deps(rows, extra);
  const result = await updateHarnessAgent({ agentId: "robin", patch, editor }, made.using);
  return { result, ...made };
}

describe("setting a harness agent's sign-in home", () => {
  it("saves a home the operator sets and ends the agent's sessions once", async () => {
    const { result, writes, endSessions } = await change({ signInHome: "agy2-home" });
    expect(result).toMatchObject({ ok: true, harness: { harness: "antigravity", signInHome: "agy2-home" } });
    expect(result.ok && result.changed).toContain("signInHome");
    expect(writes.at(-1)).toMatchObject({ signInHome: "agy2-home" });
    expect(endSessions).toHaveBeenCalledTimes(1);
    expect(endSessions).toHaveBeenCalledWith("robin", "sign-in-home-changed");
  });

  it("clears a home with null and ends the sessions too", async () => {
    const { result, writes, endSessions } = await change({ signInHome: null }, agy({ signInHome: "agy2-home" }));
    expect(result).toMatchObject({ ok: true, changed: ["signInHome"], harness: { signInHome: null } });
    expect(writes.at(-1)).toMatchObject({ signInHome: null });
    expect(endSessions).toHaveBeenCalledWith("robin", "sign-in-home-changed");
  });

  it("writes and ends nothing when the home stays the same", async () => {
    const { result, writes, endSessions } = await change({ signInHome: "agy2-home" }, agy({ signInHome: "agy2-home" }));
    expect(result).toMatchObject({ ok: true, changed: [] });
    expect(writes).toEqual([]);
    expect(endSessions).not.toHaveBeenCalled();
  });

  it("refuses a home for a harness on Arc's accounts", async () => {
    const rows = { robin: { ...defaultAgentHarnessRow("robin", "claude"), machine: "workstation1" } };
    const { result, writes } = await change({ signInHome: "agy2-home" }, rows);
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_unsupported" });
    expect(writes).toEqual([]);
  });

  it("refuses a home for an agent with no paired computer", async () => {
    const { result, writes } = await change({ signInHome: "agy2-home" }, agy({ machine: null }));
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_no_machine" });
    expect(writes).toEqual([]);
  });

  it("refuses moving an agent that keeps its home to a Windows computer, and writes nothing", async () => {
    const computerPlatform = vi.fn(async (nodeId: string) => (nodeId === "node-win" ? "win32" : "linux"));
    const { result, writes } = await change({ machine: "winbox" }, agy({ signInHome: "agy2-home" }), OPERATOR, {
      computerPlatform,
    });
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_windows" });
    expect(computerPlatform).toHaveBeenCalledWith("node-win");
    expect(writes).toEqual([]);
  });

  it("refuses taking an agent that keeps its home off its computer, and writes nothing", async () => {
    const { result, writes } = await change({ machine: null }, agy({ signInHome: "agy2-home" }));
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_no_machine" });
    expect(writes).toEqual([]);
  });

  it("takes an agent off its computer when the same change clears its home", async () => {
    const { result, writes } = await change({ machine: null, signInHome: null }, agy({ signInHome: "agy2-home" }));
    expect(result).toMatchObject({ ok: true, harness: { machine: null, signInHome: null } });
    expect(writes.at(-1)).toMatchObject({ machine: null, signInHome: null });
  });

  it("moves an agent that keeps its home to another POSIX computer", async () => {
    const { result } = await change({ machine: "winbox" }, agy({ signInHome: "agy2-home" }), OPERATOR, {
      computerPlatform: async () => "linux",
    });
    expect(result).toMatchObject({ ok: true, harness: { machine: "winbox", signInHome: "agy2-home" } });
  });

  it("refuses a name that is not one plain folder", async () => {
    for (const bad of ["../x", ".gemini", "a/b", "a~b", "a".repeat(65), "Agy2", 7]) {
      const { result, writes } = await change({ signInHome: bad });
      expect(result).toMatchObject({ ok: false, error: "invalid_harness" });
      expect(writes).toEqual([]);
    }
  });

  it("refuses a home on a Windows computer and writes nothing", async () => {
    const computerPlatform = vi.fn(async () => "win32");
    const { result, writes, endSessions } = await change({ signInHome: "agy2-home" }, agy(), OPERATOR, {
      computerPlatform,
    });
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_windows" });
    expect(computerPlatform).toHaveBeenCalledWith("node-7");
    expect(writes).toEqual([]);
    expect(endSessions).not.toHaveBeenCalled();
  });

  it("does not refuse a home on a computer whose platform is unknown", async () => {
    for (const platform of [undefined, ""]) {
      const { result } = await change({ signInHome: "agy2-home" }, agy(), OPERATOR, {
        computerPlatform: async () => platform,
      });
      expect(result).toMatchObject({ ok: true, harness: { signInHome: "agy2-home" } });
    }
    const failing = await change({ signInHome: "agy2-home" }, agy(), OPERATOR, {
      computerPlatform: async () => {
        throw new Error("pairing unreadable");
      },
    });
    expect(failing.result).toMatchObject({ ok: true, harness: { signInHome: "agy2-home" } });
  });

  it("refuses an agent's change of the home without a confirm", async () => {
    const { result, writes, endSessions } = await change({ signInHome: "agy2-home" }, agy(), AGENT);
    expect(result).toMatchObject({ ok: false, error: "harness_sign_in_home_operator" });
    expect(writes).toEqual([]);
    expect(endSessions).not.toHaveBeenCalled();
    const cleared = await change({ signInHome: null }, agy({ signInHome: "agy2-home" }), AGENT);
    expect(cleared.result).toMatchObject({ ok: false, error: "harness_sign_in_home_operator" });
  });

  it("lets an agent's change that keeps the home through", async () => {
    const { result } = await change({ signInHome: "agy2-home" }, agy({ signInHome: "agy2-home" }), AGENT);
    expect(result).toMatchObject({ ok: true, changed: [] });
  });
});

describe("the roster's view of a sign-in home", () => {
  it("shows the home only when one is set", () => {
    const row = { ...defaultAgentHarnessRow("robin", "antigravity"), machine: "workstation1" };
    expect(rosterHarnessOf({ ...row, signInHome: "agy2-home" })).toMatchObject({ signInHome: "agy2-home" });
    expect(rosterHarnessOf({ ...row, signInHome: null })).not.toHaveProperty("signInHome");
    expect(rosterHarnessOf(row)).not.toHaveProperty("signInHome");
  });
});
