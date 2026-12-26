import { describe, expect, it, vi } from "vitest";
import { HARNESSES, type HarnessId } from "../../canon/harnesses/index.js";
import {
  SIDEKICK_PROCESS_STREAM_ALL_VERBS,
  SIDEKICK_PROCESS_STREAM_CAP,
  SIDEKICK_PROCESS_STREAM_RELAY_CAP,
  SIDEKICK_PROCESS_STREAM_VERBS,
} from "../../infra/sidekick-process-stream.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { HarnessReadinessDeps } from "./setup-readiness-read.js";
import { reportHarnessSetup } from "./setup-report.js";

/**
 * harness_setup's answer includes the check a start on the agent's paired computer passes: the computer connected, its
 * Sidekick carrying Arc's tools, and the agent's reach. Only the machines list and the gateway's node list are doubled.
 */

const NODE = "node-7f3a";
const MACHINES: Record<string, MachineRecord> = {
  studio: { name: "studio", kind: "sidekick", nodeId: NODE, setup: [], notes: "" },
};

function computer(extra: Partial<NodeListNode> = {}): NodeListNode {
  return {
    nodeId: NODE,
    displayName: "Studio",
    platform: "linux",
    caps: [SIDEKICK_PROCESS_STREAM_CAP, SIDEKICK_PROCESS_STREAM_RELAY_CAP],
    commands: [...SIDEKICK_PROCESS_STREAM_ALL_VERBS],
    connected: true,
    ...extra,
  };
}

/** A Sidekick that serves process streams and no relay. */
const NO_RELAY = { caps: [SIDEKICK_PROCESS_STREAM_CAP], commands: [...SIDEKICK_PROCESS_STREAM_VERBS] };

function report(params: {
  nodes: () => Promise<NodeListNode[]>;
  harness?: HarnessId;
  row?: Partial<AgentHarnessRow>;
  allowed?: boolean;
}) {
  const harness = params.harness ?? "antigravity";
  const row: AgentHarnessRow = {
    agentId: "robin",
    harness,
    machine: "studio",
    reach: "computer",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    modelSetBy: null,
    routingProfile: null,
    ...params.row,
  };
  const readiness = {
    config: () => ({}),
    allowed: () => params.allowed ?? true,
    agentRow: () => row,
    agentRows: () => [row],
    routingAccount: async () => "routes",
    servedModels: async () => ({ provider: "anthropic", main: "claude-opus-5-5", served: [] }),
    poolView: async () => ({ list: [], addable: [] }),
  } as unknown as HarnessReadinessDeps;
  return reportHarnessSetup({
    harness: HARNESSES[harness],
    agentId: "robin",
    deps: {
      cli: { find: () => null, ensure: async () => ({ needed: false, path: null }) },
      readiness,
      computer: { readMachine: (name) => MACHINES[name], nodes: params.nodes },
    },
  });
}

const computerCheck = (result: Awaited<ReturnType<typeof report>>) =>
  result.checks.find((check) => check.id === "computer");

describe("harness_setup's check of the agent's paired computer", () => {
  it("is ready when a start there would pass", async () => {
    const result = await report({ nodes: async () => [computer()] });
    expect(computerCheck(result)).toMatchObject({ ok: true });
    expect(result.ready).toBe(true);
  });

  it("is not ready on a Windows computer whose Sidekick carries no relay, in the start's own words", async () => {
    const result = await report({
      nodes: async () => [computer({ platform: "win32", version: "1.2.0", ...NO_RELAY })],
    });
    expect(result.ready).toBe(false);
    expect(computerCheck(result)?.says).toBe(
      "Antigravity CLI needs a Sidekick with the Windows relay, newer than 1.2.0, on Studio. Update Sidekick on Studio, then send again.",
    );
    expect(result.nextStepBy).toBe("operator");
    expect(result.nextStep).toMatch(/Update Sidekick on Studio, then run harness_setup again\.$/u);
  });

  it.each([
    ["listed as not connected", [computer({ connected: false })]],
    ["not listed", []],
  ])("is not ready when the computer is %s", async (_how, nodes) => {
    const result = await report({ nodes: async () => nodes });
    expect(result.ready).toBe(false);
    expect(computerCheck(result)?.says).toContain("is not connected now");
  });

  it("is not ready when the agent's reach needs a sandbox the harness does not have there", async () => {
    const result = await report({ nodes: async () => [computer()], row: { reach: "folder" } });
    expect(result.ready).toBe(false);
    expect(computerCheck(result)?.says).toContain("robin may change only its folder");
    expect(result.nextStep).toMatch(/Then run harness_setup again\.$/u);
  });

  it("is not ready when the row names a machine that is no paired computer", async () => {
    const result = await report({ nodes: async () => [computer()], row: { machine: "gone" } });
    expect(result.ready).toBe(false);
    expect(computerCheck(result)?.says).toContain("no longer a computer paired through Sidekick");
  });

  it("asks for another run when the computers cannot be listed", async () => {
    const result = await report({
      nodes: async () => {
        throw new Error("gateway closed");
      },
    });
    expect(result).toMatchObject({ ready: false, nextStepBy: "agent" });
    expect(computerCheck(result)?.says).not.toContain("gateway closed");
  });

  it("lists no computers for an agent on this installation, or a harness that is not allowed", async () => {
    const nodes = vi.fn(async () => [computer()]);
    expect(computerCheck(await report({ nodes, harness: "claude", row: { machine: null } }))).toBeUndefined();
    expect(computerCheck(await report({ nodes, allowed: false }))).toBeUndefined();
    expect(nodes).not.toHaveBeenCalled();
  });
});
