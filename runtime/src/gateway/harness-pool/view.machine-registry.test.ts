import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentHarnessRow } from "../../agents/agent-harness/store.js";
import type { MachineRecord } from "../../machines/types.js";

// The view's default reader of the machines list and the agents pinned to its machines, over list rows of the test's
// own: names come from the list as written there, a damaged record names nothing, and an agent with no pin has none.

const machines = vi.hoisted(() => ({ list: [] as MachineRecord[], agents: [] as AgentHarnessRow[], reads: 0 }));

vi.mock("../../machines/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../machines/store.js")>()),
  listMachines: () => {
    machines.reads += 1;
    return machines.list;
  },
}));

vi.mock("../../agents/agent-harness/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-harness/store.js")>()),
  listAgentHarnesses: () => machines.agents,
}));

const { defaultMachineRegistry } = await import("./view.js");

function agent(agentId: string, machine: string | null, signInHome?: string): AgentHarnessRow {
  return { agentId, harness: "antigravity", machine, ...(signInHome ? { signInHome } : {}) } as AgentHarnessRow;
}

beforeEach(() => {
  machines.reads = 0;
  machines.list = [
    { name: "local", kind: "local", setup: [], notes: "" },
    { name: "desk-wsl", kind: "sidekick", nodeId: "node-pc", setup: [], notes: "" },
    { name: "ci-server", kind: "ssh", address: { host: "ci.example.com" }, setup: [], notes: "" },
    { name: "damaged-7", kind: "damaged", damage: "unreadable", rowid: 7, setup: [], notes: "" },
  ] as MachineRecord[];
  machines.agents = [
    agent("agy-home", "Desk-WSL", "agy-2"),
    agent("agy-own", "desk-wsl"),
    agent("on-server", "ci-server"),
    agent("on-damaged", "damaged-7"),
    agent("unpinned", null),
  ];
});

describe("the machines list as the harness view reads it", () => {
  it("names a paired computer by its list name", () => {
    const registry = defaultMachineRegistry();
    expect(registry.machineNameOf("node-pc")).toBe("desk-wsl");
    expect(registry.machineNameOf("node-unknown")).toBeUndefined();
  });

  it("gives a session its agent's computer and home, matching the pin case-blind", () => {
    const registry = defaultMachineRegistry();
    expect(registry.sessionNodeIdOf("agent:agy-home:acp:s")).toEqual({ nodeId: "node-pc", home: "agy-2" });
    expect(registry.sessionNodeIdOf("agent:agy-own:acp:s")).toEqual({ nodeId: "node-pc" });
    expect(registry.sessionNodeIdOf("agent:on-server:acp:s")).toBeUndefined();
  });

  it("gives an agent's pinned machine, with no node for a server, and none for a damaged record or no pin", () => {
    const registry = defaultMachineRegistry();
    expect(registry.agentMachineOf("agent:agy-own:acp:s")).toEqual({ name: "desk-wsl", nodeId: "node-pc" });
    expect(registry.agentMachineOf("agent:on-server:acp:s")).toEqual({ name: "ci-server" });
    expect(registry.agentMachineOf("agent:on-damaged:acp:s")).toBeUndefined();
    expect(registry.agentMachineOf("agent:unpinned:acp:s")).toBeUndefined();
  });

  it("reads the list once per view however many sessions ask", () => {
    const registry = defaultMachineRegistry();
    for (let i = 0; i < 50; i += 1) {
      registry.agentMachineOf(`agent:agy-own:acp:${i}`);
      registry.machineNameOf("node-pc");
    }
    expect(machines.reads).toBe(1);
  });
});
