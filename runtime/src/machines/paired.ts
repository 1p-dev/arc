/**
 * Paired computers as the machines list sees them: which of the nodes this
 * installation knows is a computer that can run a harness, the one an add
 * names, and what the list says of each (its name, whether it is connected,
 * what it is, and whether its access lets it run commands). Pure: the nodes
 * come in from `node.list` (the tool reads it), so a test hands in its own.
 *
 * What Sidekick reports of a computer's hardware is one phrase,
 * `<make and model>, <processor>, <memory> GB` (the companions'
 * `MachineHardware`), kept on the pairing so an offline computer still says
 * what it is. The memory and the processor are read out of it for the list,
 * so an agent can choose a computer with room for heavy work; a phrase that
 * does not end in a memory figure gives none.
 */

import { readA2aPeerText } from "../a2a/peer-text.js";
import { NODE_SHELL_RUN_COMMAND } from "../infra/node-commands.js";
import { isSidekickBrowserSurfaceNode } from "../infra/sidekick-contract.js";
import { readSidekickModeFromCaps, sidekickCapsAdmitShell, sidekickModeLabel } from "../infra/sidekick-mode.js";
import { resolveShownDeviceName } from "../shared/device-name.js";
import type { NodeListNode } from "../shared/node-list-types.js";
import { resolveNodeMatches } from "../shared/node-match.js";
import type { MachineRecord } from "./types.js";

const SHOWN_CHARS = 64;
const MEMORY_GB = /^(\d{1,6}(?:\.\d{1,2})?)\s*GB$/i;

function declaresShell(node: NodeListNode): boolean {
  return Array.isArray(node.commands) && node.commands.includes(NODE_SHELL_RUN_COMMAND);
}

/**
 * Whether a node is a computer paired with this installation that can run a
 * harness: a connected Sidekick that runs a shell, or one that is offline and
 * said what machine it is when it last connected. A browser is never one (it
 * has no shell), and neither is a headless node host that only runs
 * `system.run`.
 */
export function isPairedComputer(node: NodeListNode): boolean {
  if (node.paired !== true || isSidekickBrowserSurfaceNode(node)) {
    return false;
  }
  return node.connected === true ? declaresShell(node) : Boolean(node.hardware || node.machineId);
}

/** What the hardware phrase says of the memory and the processor, as far as it says. */
export function readHardware(phrase: string | undefined): { memoryGb?: number; cpu?: string } {
  const text = phrase ? readA2aPeerText(phrase, SHOWN_CHARS) : null;
  if (!text) {
    return {};
  }
  const parts = text.split(", ").map((part) => part.trim());
  const memory = MEMORY_GB.exec(parts.at(-1) ?? "");
  const memoryGb = memory ? Number(memory[1]) : Number.NaN;
  // A phrase that does not end in a real memory figure is not the companions' shape, so nothing in it is read.
  if (!Number.isFinite(memoryGb) || memoryGb <= 0) {
    return {};
  }
  const cpu = parts.length >= 3 ? parts.at(-2) : undefined;
  return { memoryGb, ...(cpu ? { cpu } : {}) };
}

function shownName(node: NodeListNode): string {
  return readA2aPeerText(resolveShownDeviceName(node) ?? "", SHOWN_CHARS) ?? node.nodeId;
}

/** A computer as the list shows it: its name, its node id, whether it is connected and what it can take on. */
export function computerForModel(node: NodeListNode) {
  const hardware = node.hardware ? readA2aPeerText(node.hardware, SHOWN_CHARS) : null;
  const mode = node.connected === true ? readSidekickModeFromCaps(node.caps) : undefined;
  return {
    computer: shownName(node),
    node: node.nodeId,
    connected: node.connected === true,
    ...(node.platform ? { platform: readA2aPeerText(node.platform, SHOWN_CHARS) ?? undefined } : {}),
    ...(hardware ? { hardware } : {}),
    ...readHardware(node.hardware),
    ...(mode ? { access: sidekickModeLabel(mode) } : {}),
    // Whether its access lets it run commands now: Change things with Run commands ticked, or Full access.
    ...(node.connected === true ? { runsCommands: sidekickCapsAdmitShell(node.caps) } : {}),
  };
}

/** The paired computers no record in the list holds yet, for the list to offer. */
export function unlistedComputers(nodes: readonly NodeListNode[], machines: readonly MachineRecord[]): NodeListNode[] {
  const listed = new Set(machines.flatMap((machine) => (machine.kind === "sidekick" ? [machine.nodeId] : [])));
  return nodes.filter((node) => isPairedComputer(node) && !listed.has(node.nodeId));
}

export type PairedComputerPick = { ok: true; node: NodeListNode } | { ok: false; message: string };

/** The paired computer an add names, by its node id or the name its Sidekick line shows. */
export function pickPairedComputer(nodes: readonly NodeListNode[], query: string): PairedComputerPick {
  const computers = nodes.filter(isPairedComputer);
  const matches = resolveNodeMatches([...computers], query);
  const connected = matches.filter((node) => node.connected === true);
  const chosen = matches.length === 1 ? matches : connected.length === 1 ? connected : matches;
  if (chosen.length === 1 && chosen[0]) {
    return { ok: true, node: chosen[0] };
  }
  const known = computers.map((node) => `${shownName(node)} (${node.nodeId})`).join(", ");
  if (chosen.length > 1) {
    return {
      ok: false,
      message: `More than one paired computer answers to that name: ${chosen.map((node) => `${shownName(node)} (${node.nodeId})`).join(", ")}. Name one by its node id.`,
    };
  }
  return {
    ok: false,
    message: known
      ? `No computer paired with this installation answers to that name. The paired computers are: ${known}.`
      : "No computer is paired with this installation yet: sidekick-setup says how to install Sidekick on one and pair it.",
  };
}

/** Where a paired computer's record stands against the nodes this installation knows, for `seat_key`. */
export type PairedComputerStanding =
  | { ok: true; node: NodeListNode }
  | { ok: false; why: "not_paired" | "not_a_computer" | "offline" };

export function pairedComputerStanding(nodes: readonly NodeListNode[], nodeId: string): PairedComputerStanding {
  const node = nodes.find((candidate) => candidate.nodeId === nodeId);
  if (!node || node.paired !== true) {
    return { ok: false, why: "not_paired" };
  }
  if (isSidekickBrowserSurfaceNode(node)) {
    return { ok: false, why: "not_a_computer" };
  }
  if (node.connected !== true) {
    return { ok: false, why: "offline" };
  }
  return declaresShell(node) ? { ok: true, node } : { ok: false, why: "not_a_computer" };
}

/** The computer's name for a sentence: what its Sidekick line shows. */
export function pairedComputerName(node: NodeListNode): string {
  return shownName(node);
}
