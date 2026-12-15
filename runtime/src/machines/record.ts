/**
 * Building and changing a machine's record: pure, over values the boundary
 * (`validate.ts`) has already checked. What an agent reports (a setup entry, a
 * measurement) is stamped here with the time and the reporter, so the record
 * says who looked when without trusting the reporter to say so.
 */

import type { MachineRecord, Room, SetupEntry } from "./types.js";
import { MACHINE_LIMITS, type MachineAddInput, type MachineRefusal, type MachineUpdateInput } from "./validate.js";
import type { RoomReport, SetupReport } from "./validate.js";

export type Stamp = { by: string; at: number };

function stampSetup(report: SetupReport, stamp: Stamp): SetupEntry {
  return { ...report, checkedAt: stamp.at, checkedBy: stamp.by };
}

/** The reports merged in by name: a report replaces the entry of its name, and the rest stay. */
export function mergeSetup(
  current: readonly SetupEntry[],
  reports: readonly SetupReport[],
  stamp: Stamp,
): SetupEntry[] | MachineRefusal {
  const byName = new Map(current.map((entry) => [entry.name, entry]));
  for (const report of reports) {
    byName.set(report.name, stampSetup(report, stamp));
  }
  if (byName.size > MACHINE_LIMITS.setupEntries) {
    return {
      error: `a machine's setup holds at most ${MACHINE_LIMITS.setupEntries} entries; mark what is gone with installed false, or keep fewer`,
    };
  }
  return [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

/** The measurement merged over the last one: a figure not reported keeps its old value, and the stamp is new. */
export function mergeRoom(current: Room | undefined, report: RoomReport, stamp: Stamp): Room {
  return {
    ...(current?.memoryMb === undefined ? {} : { memoryMb: current.memoryMb }),
    ...(current?.diskFreeMb === undefined ? {} : { diskFreeMb: current.diskFreeMb }),
    ...(current?.cores === undefined ? {} : { cores: current.cores }),
    ...report,
    measuredAt: stamp.at,
    measuredBy: stamp.by,
  };
}

/** A new server or paired computer, with whatever findings its adder brought. */
export function buildMachine(input: MachineAddInput, stamp: Stamp): MachineRecord | MachineRefusal {
  const setup = mergeSetup([], input.setup ?? [], stamp);
  if ("error" in setup) {
    return setup;
  }
  const common = {
    name: input.name,
    setup,
    ...(input.room ? { room: mergeRoom(undefined, input.room, stamp) } : {}),
    notes: input.notes ?? "",
    provenance: { createdBy: stamp.by, createdAt: stamp.at, updatedBy: stamp.by, updatedAt: stamp.at },
  };
  return input.kind === "sidekick"
    ? { ...common, kind: "sidekick", nodeId: input.nodeId }
    : { ...common, kind: "ssh", address: input.address };
}

/**
 * The record after an update. The connection of an ssh machine may change;
 * the installation's own machine and a paired computer have none to change
 * (a paired computer is reached by its node), so a request to change it is
 * refused rather than dropped.
 */
export function applyMachineUpdate(
  current: MachineRecord,
  input: MachineUpdateInput,
  stamp: Stamp,
): MachineRecord | MachineRefusal {
  if (current.kind === "damaged") {
    return { error: `${current.name}: ${current.damage}` };
  }
  const touchesAddress = Object.keys(input.address).length > 0;
  if (current.kind === "local" && touchesAddress) {
    return { error: `${current.name} is this installation's own machine and has no host, port, user or key to change` };
  }
  if (current.kind === "sidekick" && touchesAddress) {
    return {
      error: `${current.name} is a paired computer, reached through Sidekick: it has no host, port, user or key to change`,
    };
  }
  if (input.nodeId !== undefined && current.kind !== "sidekick") {
    return {
      error:
        current.kind === "local"
          ? `${current.name} is this installation's own machine and has no paired computer node to change`
          : `${current.name} is an ssh server, not a paired computer: only a sidekick machine has a node to change`,
    };
  }
  const setup = input.setup ? mergeSetup(current.setup, input.setup, stamp) : current.setup;
  if ("error" in setup) {
    return setup;
  }
  const common = {
    name: current.name,
    setup,
    ...(input.room ? { room: mergeRoom(current.room, input.room, stamp) } : current.room ? { room: current.room } : {}),
    notes: input.notes ?? current.notes,
    ...(current.seatLimit !== undefined ? { seatLimit: current.seatLimit } : {}),
    provenance: {
      createdBy: current.provenance?.createdBy ?? stamp.by,
      createdAt: current.provenance?.createdAt ?? stamp.at,
      updatedBy: stamp.by,
      updatedAt: stamp.at,
    },
  };
  if (current.kind === "local") {
    return { ...common, kind: "local" };
  }
  return current.kind === "sidekick"
    ? { ...common, kind: "sidekick", nodeId: input.nodeId ?? current.nodeId }
    : { ...common, kind: "ssh", address: { ...current.address, ...input.address } };
}

/** Apply an optional seat ceiling change (`null` clears back to unset / None). */
export function applyMachineSeatLimit(
  current: MachineRecord,
  limit: number | null,
  stamp: Stamp,
): MachineRecord | MachineRefusal {
  if (current.kind === "damaged") {
    return { error: `${current.name}: ${current.damage}` };
  }
  const common = {
    name: current.name,
    setup: current.setup,
    ...(current.room ? { room: current.room } : {}),
    notes: current.notes,
    ...(limit !== null ? { seatLimit: limit } : {}),
    provenance: {
      createdBy: current.provenance?.createdBy ?? stamp.by,
      createdAt: current.provenance?.createdAt ?? stamp.at,
      updatedBy: stamp.by,
      updatedAt: stamp.at,
    },
  };
  if (current.kind === "local") {
    return { ...common, kind: "local" };
  }
  return current.kind === "sidekick"
    ? { ...common, kind: "sidekick", nodeId: current.nodeId }
    : { ...common, kind: "ssh", address: current.address };
}

/** Which parts of the record an update changed, by name: what the log says, never the values. */
export function changedFields(input: MachineUpdateInput): string[] {
  return [
    ...Object.keys(input.address),
    ...(input.nodeId === undefined ? [] : ["node"]),
    ...(input.setup ? ["setup"] : []),
    ...(input.room ? ["room"] : []),
    ...(input.notes === undefined ? [] : ["notes"]),
  ];
}
