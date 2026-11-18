/**
 * The `machines` tool's paired-computer parts: reading the computers this
 * installation has paired (`node.list`), showing a paired computer's record
 * with what its pairing and connection say of it now, turning an add's `node`
 * into the node id it is paired as, and reading the harness a seat key is for.
 * The list answers without the computers when they cannot be read; an add
 * of a computer that cannot be checked is refused rather than stored blind.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { computerForModel, pickPairedComputer } from "../../machines/paired.js";
import type { MachineView } from "../../machines/service.js";
import {
  isMachineRefusal,
  readNodeId,
  readSetupName,
  type MachineAddInput,
  type MachineAddRequest,
} from "../../machines/validate.js";
import type { NodeListNode } from "../../shared/node-list-types.js";
import { HARNESS_DISPLAY_NAMES } from "../harness-scope.js";
import { ToolInputError } from "./common.js";

const log = createSubsystemLogger("agents/machines");

export const NODES_UNREAD =
  "The paired computers could not be read just now, so the list shows their records without whether each is connected.";

/** The nodes this installation knows, or undefined when they cannot be read now. */
export async function readNodes(listNodes: () => Promise<NodeListNode[]>): Promise<NodeListNode[] | undefined> {
  try {
    return await listNodes();
  } catch (error) {
    log.warn(`evt=machines-nodes-unread error=${error instanceof Error ? error.name : "unknown"}`);
    return undefined;
  }
}

/** A paired computer's record with what its pairing and its connection say of it now; any other record as it is. */
export function withComputer<T extends object>(view: MachineView, shown: T, nodes: NodeListNode[] | undefined) {
  if (view.machine.kind !== "sidekick" || !nodes) {
    return shown;
  }
  const nodeId = view.machine.nodeId;
  const node = nodes.find((candidate) => candidate.nodeId === nodeId);
  return {
    ...shown,
    computer:
      node && node.paired === true
        ? computerForModel(node)
        : {
            node: nodeId,
            paired: false,
            note: "This installation has no paired computer with this node id: remove the record, and add the computer again once it is paired.",
          },
  };
}

/** The harness a seat key is for: one of the harnesses Arc knows, by its routing name, or none. */
export function readSeatKeyHarness(value: unknown): string | undefined {
  if (value === undefined || value === null || (typeof value === "string" && !value.trim())) {
    return undefined;
  }
  const name = readSetupName(value, "harness");
  if (isMachineRefusal(name) || !Object.hasOwn(HARNESS_DISPLAY_NAMES, name)) {
    throw new ToolInputError(
      `harness must be one of ${Object.keys(HARNESS_DISPLAY_NAMES).join(", ")}: the coding harness the key is for.`,
    );
  }
  return name;
}

/** An add as the store takes it: a paired computer named by `node` becomes the node id it is paired as. */
export async function resolveAdd(
  request: MachineAddRequest,
  listNodes: () => Promise<NodeListNode[]>,
): Promise<MachineAddInput | { refusal: string }> {
  if (request.kind === "ssh") {
    return request;
  }
  const nodes = await readNodes(listNodes);
  if (!nodes) {
    return { refusal: "The paired computers could not be read just now, so nothing was added. Ask again in a moment." };
  }
  const picked = pickPairedComputer(nodes, request.node);
  if (!picked.ok) {
    return { refusal: picked.message };
  }
  // The id is the pairing's, read through the boundary like anything else stored: one outside its shape is refused.
  const nodeId = readNodeId(picked.node.nodeId);
  if (isMachineRefusal(nodeId)) {
    return { refusal: `That computer's node id is not one the list can hold (${nodeId.error}).` };
  }
  return {
    name: request.name,
    kind: "sidekick",
    nodeId,
    ...(request.notes === undefined ? {} : { notes: request.notes }),
    ...(request.setup === undefined ? {} : { setup: request.setup }),
    ...(request.room === undefined ? {} : { room: request.room }),
  };
}
