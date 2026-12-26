import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowRun, FlowRunTrigger } from "../../flowdown/lib/types.js";

/**
 * The mark a flow's agent call puts on its agent run (`flowCallCliDoor`): the flow's ask for a question from a run
 * that is not restricted, whatever started it, and nothing otherwise.
 */

const restricted = vi.hoisted(() => ({ runIds: new Set<string>(), calls: [] as string[] }));

vi.mock("../../flowdown/runtime/grants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/runtime/grants.js")>()),
  isRestrictedAskAgentFlowRun: (run: { id: string }) => {
    restricted.calls.push(run.id);
    return restricted.runIds.has(run.id);
  },
}));

import { flowCallCliDoor } from "./flow-cli-door.js";

const ALL_KINDS = [
  "manual",
  "flow",
  "agent",
  "trigger",
  "cron",
  "event",
  "webhook",
  "poller",
  "validation",
] as const satisfies ReadonlyArray<FlowRunTrigger["kind"]>;

function flowRun(id: string, kind: FlowRunTrigger["kind"] = "manual"): FlowRun {
  return {
    id,
    flowName: "door-flow",
    triggeredBy: { kind, ref: `ref-${id}` },
    parentRunId: null,
  } as unknown as FlowRun;
}

const UNRESTRICTED = () => false;
const RESTRICTED = () => true;
const THROWING = () => {
  throw new Error("store unreadable");
};

describe("flowCallCliDoor", () => {
  beforeEach(() => {
    restricted.runIds.clear();
    restricted.calls.length = 0;
  });

  it.each(ALL_KINDS)("marks a question from an unrestricted %s run as the flow's ask", (kind) => {
    expect(flowCallCliDoor(flowRun("run-1", kind), { ownerFlowAsk: true }, UNRESTRICTED)).toEqual({
      kind: "flow-ask",
    });
  });

  it.each(ALL_KINDS)("marks nothing on a plain call from an unrestricted %s run", (kind) => {
    expect(flowCallCliDoor(flowRun("run-1", kind), { ownerFlowAsk: false }, UNRESTRICTED)).toBeUndefined();
  });

  it.each([true, false])("marks nothing for a restricted run (ownerFlowAsk %s)", (ownerFlowAsk) => {
    expect(flowCallCliDoor(flowRun("run-1"), { ownerFlowAsk }, RESTRICTED)).toBeUndefined();
  });

  it("marks nothing when reading whether the run is restricted throws", () => {
    expect(flowCallCliDoor(flowRun("run-1"), { ownerFlowAsk: true }, THROWING)).toBeUndefined();
  });

  it("asks whether the run is restricted with the run it is given", () => {
    const seen: string[] = [];
    flowCallCliDoor(flowRun("run-7"), { ownerFlowAsk: true }, (run) => {
      seen.push(run.id);
      return false;
    });
    expect(seen).toEqual(["run-7"]);
  });

  it("reads isRestrictedAskAgentFlowRun when no reader is given", () => {
    restricted.runIds.add("restricted-run");
    expect(flowCallCliDoor(flowRun("open-run", "webhook"), { ownerFlowAsk: true })).toEqual({ kind: "flow-ask" });
    expect(flowCallCliDoor(flowRun("restricted-run", "webhook"), { ownerFlowAsk: true })).toBeUndefined();
    expect(flowCallCliDoor(flowRun("open-run", "webhook"), { ownerFlowAsk: false })).toBeUndefined();
    expect(restricted.calls).toEqual(["open-run", "restricted-run"]);
  });
});
