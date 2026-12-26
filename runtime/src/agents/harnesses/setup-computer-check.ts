/**
 * `harness_setup`'s check of the paired computer a harness agent runs on: the machine its row names, resolved as a start
 * resolves it (`placeFor`), then the place's own `check`, which every start there passes (connected, a platform the
 * harness runs on, a Sidekick that carries Arc's tools, the agent's reach), on the computer's facts now. Without it a
 * computer that would refuse the first session reads as ready. Nothing is started there.
 */

import { placeFor } from "../../acp/harness-client/place/place-for.js";
import { sidekickPlace } from "../../acp/harness-client/place/sidekick-place.js";
import type { AcpTransport } from "../../acp/harness-client/transport.js";
import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { harnessComputerFacts } from "../../gateway/harness-computer-facts.js";
import { type LoopbackGatewayClient, withLoopbackGateway } from "../../gateway/loopback/client.js";
import { readMachine } from "../../machines/store.js";
import type { MachineRecord } from "../../machines/types.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import type { AgentHarnessRow } from "../agent-harness/store.js";
import type { HarnessSetupCheck } from "./setup-readiness.js";

/** The check beside the readiness's own, in the same shape. */
export type HarnessComputerCheck = Omit<HarnessSetupCheck, "id"> & { id: "computer" };

export type HarnessComputerCheckDeps = {
  readMachine: (name: string) => MachineRecord | undefined;
  /** The paired computers as the gateway lists them now, connected or not. */
  nodes: () => Promise<NodeListNode[]>;
};

export const DEFAULT_HARNESS_COMPUTER_CHECK_DEPS: HarnessComputerCheckDeps = {
  readMachine: (name) => readMachine(name),
  nodes: async () =>
    (
      await withLoopbackGateway((client: LoopbackGatewayClient) =>
        client.request<{ nodes?: NodeListNode[] }>("node.list", {}),
      )
    ).nodes ?? [],
};

/** How the start's sentences end when the person is to try again: in setup, that is another run of it. */
const START_AGAIN = "then send again.";

/** The check reads facts alone, so its place never opens a process. */
const NO_TRANSPORT: AcpTransport = {
  open: async () => {
    throw new Error("harness_setup's computer check starts no process.");
  },
};

function refused(error: string): HarnessComputerCheck {
  const step = error.endsWith(START_AGAIN)
    ? `${error.slice(0, -START_AGAIN.length)}then run harness_setup again.`
    : `${error} Then run harness_setup again.`;
  return { id: "computer", ok: false, says: error, fix: { by: "operator", step } };
}

/** The check, or none for an agent that runs on this installation. Never throws. */
export async function checkHarnessAgentComputer(
  harness: HarnessDefinition,
  row: AgentHarnessRow,
  deps: HarnessComputerCheckDeps,
): Promise<HarnessComputerCheck | undefined> {
  if (!row.machine) {
    return undefined;
  }
  try {
    const place = placeFor({ row, readMachine: deps.readMachine });
    if (!place.ok) {
      return refused(place.error);
    }
    if (place.ref.kind !== "sidekick") {
      return undefined;
    }
    const { name, nodeId } = place.ref;
    const node = (await deps.nodes()).find((one) => one.nodeId === nodeId && one.connected === true);
    const facts = harnessComputerFacts(node);
    const verdict = sidekickPlace({ name, nodeId }, { transport: () => NO_TRANSPORT, facts: () => facts }).check(
      harness,
      { agentId: row.agentId, reach: row.reach },
    );
    return verdict.ok
      ? { id: "computer", ok: true, says: `${name} is connected, and ${harness.displayName} can start there.` }
      : refused(verdict.error);
  } catch {
    return {
      id: "computer",
      ok: false,
      says: `The computer ${row.machine} could not be checked just now.`,
      fix: { by: "agent", step: "Run harness_setup again in a moment." },
    };
  }
}
