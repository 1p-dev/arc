import { NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import { sidekickRunCommandsRequirement } from "../infra/sidekick-linux-wording.js";
import { readSidekickModeFromCaps, sidekickCapsAdmitShell, sidekickModeLabel } from "../infra/sidekick-mode.js";
import { listMachines } from "../machines/store.js";
import { deviceNameKey, resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { resolveNodeMatches } from "../shared/node-match.js";
import { describeOfflineNode, describeOfflineNodes } from "../shared/node-offline-note.js";

/**
 * Which computer an `exec host=node` call runs on when the model named none.
 *
 * The rule this replaces picked the first node in the list, which on a two-node
 * account silently ran the command on whichever one the registry happened to
 * sort first (`private-repo/1p/plans/sidekick/sections/05-full-access.md`, gateway item 1). A command
 * that runs on the wrong person's computer is not a defect a later message can
 * undo, so an ambiguous choice is an error naming the candidates, never a pick.
 *
 * Ownership is deliberately absent from this decision. The plan asks for the
 * Sidekick node attached to the session's own profile, and nothing in the runtime
 * can answer that today: no paired-node record, paired-device record, node
 * session or bootstrap-token record carries the user who redeemed it, and no
 * resolver turns a chat session key into a Player One user id (checked 2026-09-06).
 * Adding the user id at bootstrap redemption alone would not close it, because
 * the requesting side of the comparison would still be missing. The ordering
 * below therefore stops at "the only one", and the error carries the ids the
 * model needs to ask the person which computer they meant.
 */

export type ExecNodeSelection = { ok: true; node: NodeListNode } | { ok: false; message: string };

/** Minimal shape of a record from the `machines` list so `exec host=node` can resolve machine names. */
export type ExecNodeMachineAlias = {
  name: string;
  kind: "local" | "ssh" | "sidekick" | "damaged";
  nodeId?: string;
};

const SYSTEM_RUN_COMMAND = "system.run";

function declares(node: NodeListNode, command: string): boolean {
  return Array.isArray(node.commands) && node.commands.includes(command);
}

export function isSidekickShellNode(node: NodeListNode | undefined): boolean {
  return node ? declares(node, NODE_SHELL_RUN_COMMAND) : false;
}

function machineAliasForNode(node: NodeListNode, machines?: readonly ExecNodeMachineAlias[]): string | undefined {
  if (!machines || machines.length === 0) {
    return undefined;
  }
  const alias = machines.find((m) => m.kind === "sidekick" && m.nodeId === node.nodeId);
  if (!alias) {
    return undefined;
  }
  const shown = resolveShownDeviceName(node);
  if (shown && deviceNameKey(shown) === deviceNameKey(alias.name)) {
    return undefined;
  }
  return alias.name;
}

function describe(node: NodeListNode, machines?: readonly ExecNodeMachineAlias[]): string {
  const name = resolveShownDeviceName(node);
  const base = name ? `${name} (${node.nodeId})` : node.nodeId;
  const alias = machineAliasForNode(node, machines);
  const label = alias ? `${base} [machine: ${alias}]` : base;
  const mode = readSidekickModeFromCaps(node.caps);
  return mode ? `${label} in ${sidekickModeLabel(mode)}` : label;
}

function ambiguous(
  kind: string,
  candidates: NodeListNode[],
  machines?: readonly ExecNodeMachineAlias[],
): ExecNodeSelection {
  return {
    ok: false,
    message:
      `exec host=node has ${candidates.length} ${kind} to choose from and no node was named, so nothing was run. ` +
      `Pass node with one of: ${candidates.map((n) => describe(n, machines)).join(", ")}.`,
  };
}

function matchMachineAliases(machines: readonly ExecNodeMachineAlias[], query: string): ExecNodeMachineAlias[] {
  const lower = query.toLowerCase();
  const exact = machines.filter((m) => m.kind !== "damaged" && m.name.toLowerCase() === lower);
  if (exact.length > 0) {
    return exact;
  }
  const qKey = deviceNameKey(query);
  return machines.filter((m) => m.kind !== "damaged" && deviceNameKey(m.name) === qKey);
}

/**
 * The named computer, or a refusal when it is paired but not connected and lists no command to run: a computer that
 * is away can list none, which says nothing of what it supports. One that still lists a command goes on to its own
 * path, which can wake it.
 */
function named(node: NodeListNode): ExecNodeSelection {
  if (node.connected !== false || declares(node, NODE_SHELL_RUN_COMMAND) || declares(node, SYSTEM_RUN_COMMAND)) {
    return { ok: true, node };
  }
  return {
    ok: false,
    message:
      `exec host=node: ${describeOfflineNode(node)}, so nothing was run. It may be reconnecting: try once more in a ` +
      "minute, and if it is still away ask the user to check that Sidekick is running on it.",
  };
}

/**
 * Choose the node for a command, given the model's optional `node` query.
 *
 * A named node resolves first through the shared matcher (`shared/node-match.ts`),
 * which reads each node's shown name (`shared/device-name.ts`: `label` over
 * `displayName`) so the name on the Sidekick standing line reaches the same
 * computer here as in `nodes` and `browser`. When no paired node matches directly,
 * any sidekick record in `machines` whose name matches the query resolves to its
 * paired node id so a name from either list reaches the computer. A connected node
 * that runs neither exec shape is still returned -- that refusal belongs to the
 * caller, which can say which shape is missing. A disconnected one is refused here
 * as disconnected (`named`).
 */
export function selectExecNode(params: {
  nodes: NodeListNode[];
  query?: string;
  machines?: readonly ExecNodeMachineAlias[];
}): ExecNodeSelection {
  const query = params.query?.trim();
  if (query) {
    const matches = resolveNodeMatches(params.nodes, query);
    if (matches.length === 1) {
      const directNode = matches[0];
      if (params.machines && params.machines.length > 0) {
        const conflictingSidekicks = matchMachineAliases(params.machines, query).filter(
          (m) => m.kind === "sidekick" && m.nodeId && m.nodeId !== directNode.nodeId,
        );
        if (conflictingSidekicks.length > 0) {
          const conflictingPaired: NodeListNode[] = [];
          const conflictingUnpaired: ExecNodeMachineAlias[] = [];
          const seenNodeIds = new Set<string>([directNode.nodeId]);
          for (const machine of conflictingSidekicks) {
            const targetId = machine.nodeId!;
            if (seenNodeIds.has(targetId)) {
              continue;
            }
            seenNodeIds.add(targetId);
            const paired = params.nodes.find((n) => n.nodeId === targetId);
            if (paired) {
              conflictingPaired.push(paired);
            } else {
              conflictingUnpaired.push(machine);
            }
          }
          if (conflictingPaired.length > 0 && conflictingUnpaired.length === 0) {
            return ambiguous(`nodes named "${query}"`, [directNode, ...conflictingPaired], params.machines);
          }
          if (conflictingUnpaired.length > 0) {
            const options = [
              describe(directNode, params.machines),
              ...conflictingPaired.map((n) => describe(n, params.machines)),
              ...conflictingUnpaired.map((m) => `machine "${m.name}" (${m.nodeId}, not paired)`),
            ];
            return {
              ok: false,
              message:
                `exec host=node has conflicting targets named "${query}", so nothing was run. ` +
                `Pass the node id for one of: ${options.join(", ")}.`,
            };
          }
        }
      }
      return named(directNode);
    }
    if (matches.length > 1) {
      return ambiguous(`nodes named "${query}"`, matches, params.machines);
    }
    const knownNodesSentence =
      params.nodes.length > 0
        ? `Known nodes: ${params.nodes.map((n) => describe(n, params.machines)).join(", ")}.`
        : "No node is paired with this instance.";
    if (params.machines && params.machines.length > 0) {
      const machineMatches = matchMachineAliases(params.machines, query);
      if (machineMatches.length === 1) {
        const machine = machineMatches[0];
        if (machine.kind === "sidekick" && machine.nodeId) {
          const linked = params.nodes.find((n) => n.nodeId === machine.nodeId);
          if (linked) {
            return named(linked);
          }
          return {
            ok: false,
            message:
              `exec host=node: machine "${machine.name}" points to node ${machine.nodeId}, which is not paired with this instance. ` +
              `Update its node with machines update, or pass a known node. ${knownNodesSentence}`,
          };
        }
        if (machine.kind === "local") {
          return {
            ok: false,
            message: `exec host=node: "${machine.name}" is this installation's own machine (use host=gateway, not host=node). ${knownNodesSentence}`,
          };
        }
        if (machine.kind === "ssh") {
          return {
            ok: false,
            message: `exec host=node: "${machine.name}" is an ssh machine, not a paired Sidekick node. ${knownNodesSentence}`,
          };
        }
      } else if (machineMatches.length > 1) {
        const names = machineMatches.map((m) => m.name).join(", ");
        return {
          ok: false,
          message: `exec host=node: "${query}" matches multiple machines (${names}). ${knownNodesSentence}`,
        };
      }
    }
    return {
      ok: false,
      message: `exec host=node: no paired node matches "${query}". ${knownNodesSentence}`,
    };
  }

  const sidekickNodes = params.nodes.filter((node) => declares(node, NODE_SHELL_RUN_COMMAND));
  if (sidekickNodes.length === 1) {
    return { ok: true, node: sidekickNodes[0] };
  }
  if (sidekickNodes.length > 1) {
    // A computer that has told us it will not run a shell -- below Change
    // things, or in Change things without Run commands ticked -- is not a
    // candidate to be ambiguous about. One that has said nothing still is: an
    // older companion reports no mode, and its own gate answers.
    const eligible = sidekickNodes.filter((node) => sidekickCapsAdmitShell(node.caps));
    if (eligible.length === 1) {
      return { ok: true, node: eligible[0] };
    }
    // None eligible: hand the single-computer case on so the caller answers in
    // the computer's own words, and name every mode when there are several.
    return ambiguous("attached computers", eligible.length > 1 ? eligible : sidekickNodes);
  }

  const execNodes = params.nodes.filter((node) => declares(node, SYSTEM_RUN_COMMAND));
  if (execNodes.length === 1) {
    return { ok: true, node: execNodes[0] };
  }
  if (execNodes.length > 1) {
    return ambiguous("node hosts", execNodes);
  }

  // The standing line can still be naming a computer that has just gone, so
  // the refusal that contradicts it says which one and when, and says to tell
  // the user rather than to try again. See shared/node-offline-note.ts.
  const offline = describeOfflineNodes(params.nodes);
  return {
    ok: false,
    message:
      params.nodes.length > 0
        ? `exec host=node: no attached node can run commands. Paired nodes: ${params.nodes
            .map((node) => describe(node, params.machines))
            .join(", ")}. A computer must be connected and running Sidekick ${sidekickRunCommandsRequirement(
            params.nodes.map((node) => node.platform),
          )}, or be a node host that supports system.run.` + (offline ? ` ${offline}` : "")
        : "exec host=node requires a paired node (none available). This requires a companion app or node host.",
  };
}

/**
 * The one resolver for `exec host=node` target selection: resolves `query`
 * against `nodes` and the `machines` list (read fail-open when `query` is
 * present and no `machines` list was supplied) so command execution and
 * pre-run surfaces such as approval cards always agree on the target computer.
 */
export function resolveExecNodeSelection(params: {
  nodes: NodeListNode[];
  query?: string;
  machines?: readonly ExecNodeMachineAlias[];
}): ExecNodeSelection {
  const query = params.query?.trim();
  let machines = params.machines;
  if (machines === undefined && query) {
    try {
      machines = listMachines();
    } catch {
      machines = undefined;
    }
  }
  return selectExecNode({ nodes: params.nodes, query: params.query, machines });
}
