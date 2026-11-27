/**
 * The `machines` tool's paired-computer parts: reading the computers this
 * installation has paired (`node.list`), showing a paired computer's record
 * with what its pairing and connection say of it now, and turning an add's `node`
 * into the node id it is paired as.
 * The list answers without the computers when they cannot be read; an add
 * of a computer that cannot be checked is refused rather than stored blind.
 */

import { createSubsystemLogger } from "../../logging/subsystem.js";
import { computerForModel, pickPairedComputer } from "../../machines/paired.js";
import type { MachineView } from "../../machines/service.js";
import {
  isMachineRefusal,
  readNodeId,
  type MachineAddInput,
  type MachineAddRequest,
  type MachineUpdateInput,
  type MachineUpdateRequest,
} from "../../machines/validate.js";
import type { NodeListNode } from "../../shared/node-list-types.js";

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
            note: "This installation has no paired computer with this node id: update the record's node, or remove it and add the computer again once it is paired.",
          },
  };
}

/** Resolve a paired-computer name or node id against `node.list`, validating the resulting id through the boundary. */
async function resolvePairedNodeId(
  query: string,
  listNodes: () => Promise<NodeListNode[]>,
  unchangedVerb: "added" | "updated",
): Promise<string | { refusal: string }> {
  const nodes = await readNodes(listNodes);
  if (!nodes) {
    return {
      refusal: `The paired computers could not be read just now, so nothing was ${unchangedVerb}. Ask again in a moment.`,
    };
  }
  const picked = pickPairedComputer(nodes, query);
  if (!picked.ok) {
    return { refusal: picked.message };
  }
  // The id is the pairing's, read through the boundary like anything else stored: one outside its shape is refused.
  const nodeId = readNodeId(picked.node.nodeId);
  if (isMachineRefusal(nodeId)) {
    return { refusal: `That computer's node id is not one the list can hold (${nodeId.error}).` };
  }
  return nodeId;
}

/** An add as the store takes it: a paired computer named by `node` becomes the node id it is paired as. */
export async function resolveAdd(
  request: MachineAddRequest,
  listNodes: () => Promise<NodeListNode[]>,
): Promise<MachineAddInput | { refusal: string }> {
  if (request.kind === "ssh") {
    return request;
  }
  const nodeId = await resolvePairedNodeId(request.node, listNodes, "added");
  if (typeof nodeId !== "string") {
    return nodeId;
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

/** An update as the store takes it: when `node` is given, resolve it to the paired computer's node id. */
export async function resolveUpdate(
  request: MachineUpdateRequest,
  listNodes: () => Promise<NodeListNode[]>,
): Promise<MachineUpdateInput | { refusal: string }> {
  const { node, ...rest } = request;
  if (node === undefined) {
    return rest;
  }
  const nodeId = await resolvePairedNodeId(node, listNodes, "updated");
  if (typeof nodeId !== "string") {
    return nodeId;
  }
  return { ...rest, nodeId };
}
