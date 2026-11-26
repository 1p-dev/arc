import { NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import { sidekickRunCommandsRequirement } from "../infra/sidekick-linux-wording.js";
import { readSidekickModeFromCaps, sidekickCapsAdmitShell, sidekickModeLabel } from "../infra/sidekick-mode.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { resolveNodeMatches } from "../shared/node-match.js";
import { describeOfflineNodes } from "../shared/node-offline-note.js";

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

const SYSTEM_RUN_COMMAND = "system.run";

function declares(node: NodeListNode, command: string): boolean {
  return Array.isArray(node.commands) && node.commands.includes(command);
}

export function isSidekickShellNode(node: NodeListNode | undefined): boolean {
  return node ? declares(node, NODE_SHELL_RUN_COMMAND) : false;
}

function describe(node: NodeListNode): string {
  const name = resolveShownDeviceName(node);
  const label = name ? `${name} (${node.nodeId})` : node.nodeId;
  const mode = readSidekickModeFromCaps(node.caps);
  return mode ? `${label} in ${sidekickModeLabel(mode)}` : label;
}

function ambiguous(kind: string, candidates: NodeListNode[]): ExecNodeSelection {
  return {
    ok: false,
    message:
      `exec host=node has ${candidates.length} ${kind} to choose from and no node was named, so nothing was run. ` +
      `Pass node with one of: ${candidates.map(describe).join(", ")}.`,
  };
}

/**
 * Choose the node for a command, given the model's optional `node` query.
 *
 * A named node resolves through the shared matcher (`shared/node-match.ts`),
 * which reads each node's shown name (`shared/device-name.ts`: `label` over
 * `displayName`) so the name on the Sidekick standing line reaches the same
 * computer here as in `nodes` and `browser`. A node that runs neither exec
 * shape is still returned -- that refusal belongs to the caller, which can say
 * which shape is missing.
 */
export function selectExecNode(params: { nodes: NodeListNode[]; query?: string }): ExecNodeSelection {
  const query = params.query?.trim();
  if (query) {
    const matches = resolveNodeMatches(params.nodes, query);
    if (matches.length === 1) {
      return { ok: true, node: matches[0] };
    }
    if (matches.length > 1) {
      return ambiguous(`nodes named "${query}"`, matches);
    }
    return {
      ok: false,
      message:
        `exec host=node: no paired node matches "${query}". ` +
        (params.nodes.length > 0
          ? `Known nodes: ${params.nodes.map(describe).join(", ")}.`
          : "No node is paired with this instance."),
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
            .map(describe)
            .join(", ")}. A computer must be connected and running Sidekick ${sidekickRunCommandsRequirement(
            params.nodes.map((node) => node.platform),
          )}, or be a node host that supports system.run.` + (offline ? ` ${offline}` : "")
        : "exec host=node requires a paired node (none available). This requires a companion app or node host.",
  };
}
