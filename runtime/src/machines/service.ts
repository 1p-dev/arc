/**
 * The machines list: every machine with its seats, one machine, and the three
 * changes (add, update, remove). Failures are values the tool turns into
 * answers.
 *
 * Seats are read, never made: a seat is a claim in the lock pool on
 * `machine:<name>`, or on the seat resource a harness agent's row names
 * (`locks/store.ts`, read functions only), so who is where is
 * the lock's answer and this list has nothing to keep in step. The clock and
 * the session label lookup come in through `deps`, so a test sets them.
 */

import { readA2aPeerText } from "../a2a/peer-text.js";
import { revokeOrdinaryHarnessComputerConsentForComputer } from "../agents/agent-harness/ordinary-computer-consent.js";
import { getAgentHarness } from "../agents/agent-harness/store.js";
import { listActiveLockRows } from "../locks/store.js";
import type { LockRow } from "../locks/types.js";
import { applyMachineSeatLimit, applyMachineUpdate, buildMachine, changedFields, type Stamp } from "./record.js";
import { changeMachine, listMachines, readMachine } from "./store.js";
import { LOCAL_MACHINE_NAME, MACHINE_SEAT_PREFIX, MAX_MACHINES, type MachineRecord } from "./types.js";
import type { MachineAddInput, MachineFilters, MachineUpdateInput } from "./validate.js";

export type MachineDeps = {
  now: () => number;
  /** The label a session carries, when it has one. */
  sessionLabel: (sessionKey: string) => string | undefined;
};

export type Seat = {
  claimId: string;
  session: string;
  sessionLabel?: string;
  agent: string;
  /** The arc division the holder is in (stored as the claim's `arcTeam`). */
  division?: string;
  task?: string;
  reason: string;
  kind: "exclusive" | "shared";
  expiresAt: number;
};

export type MachineView = { machine: MachineRecord; seats: Seat[]; queued: number };

export type MachineFailure = {
  ok: false;
  code: "exists" | "not_found" | "refused" | "full";
  message: string;
};

export type MachineResult<T> = ({ ok: true } & T) | MachineFailure;

const SESSION_LABEL_CHARS = 64;

/**
 * A session's label as a seat shows it: a label can run to hundreds of
 * characters with line breaks, so it is clipped to 64 and read as one line of
 * text somebody else wrote. One with a control or invisible character shows no
 * label at all rather than a repaired one.
 */
function seatLabel(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const clipped = Array.from(raw).slice(0, SESSION_LABEL_CHARS).join("");
  return readA2aPeerText(clipped, SESSION_LABEL_CHARS, { foldLineBreaks: true }) ?? undefined;
}

function seatOf(row: LockRow, deps: MachineDeps): Seat {
  const sessionLabel = seatLabel(deps.sessionLabel(row.sessionKey));
  return {
    claimId: row.id,
    session: row.sessionKey,
    ...(sessionLabel ? { sessionLabel } : {}),
    agent: row.agentId,
    ...(row.arcTeam ? { division: row.arcTeam } : {}),
    ...(row.task ? { task: row.task } : {}),
    reason: row.reason,
    kind: row.kind,
    expiresAt: row.expiresAt,
  };
}

/**
 * The machine a claim is a seat on: the one its resource names, else, for a
 * harness agent whose seat has a name of its own (`machine:my-pc-codex` for
 * sessions on `my-pc`), the machine that agent runs on. Undefined for a claim
 * that is no machine's seat.
 */
function machineOfClaim(row: LockRow, machineNames: ReadonlySet<string>): string | undefined {
  const named = row.resource.startsWith(MACHINE_SEAT_PREFIX)
    ? row.resource.slice(MACHINE_SEAT_PREFIX.length)
    : undefined;
  if (named !== undefined && machineNames.has(named)) {
    return named;
  }
  const harness = getAgentHarness(row.agentId);
  return harness?.seat?.resource === row.resource ? (harness.machine ?? LOCAL_MACHINE_NAME) : named;
}

/** Held seats and the count of those waiting, by machine name, from one read of the lock pool. */
function seatsByMachine(deps: MachineDeps): Map<string, { seats: Seat[]; queued: number }> {
  const now = deps.now();
  const byName = new Map<string, { seats: Seat[]; queued: number }>();
  const machineNames = new Set(listMachines().map((machine) => machine.name));
  for (const row of listActiveLockRows()) {
    const name = machineOfClaim(row, machineNames);
    if (name === undefined) {
      continue;
    }
    const entry = byName.get(name) ?? { seats: [], queued: 0 };
    byName.set(name, entry);
    if (row.state === "waiting") {
      entry.queued += 1;
    } else if (row.state === "held" && row.expiresAt > now) {
      // A claim past its time-out is the sweeper's to end; until it does it is not a seat anybody holds.
      entry.seats.push(seatOf(row, deps));
    }
  }
  return byName;
}

function viewOf(machine: MachineRecord, seated: Map<string, { seats: Seat[]; queued: number }>): MachineView {
  const found = seated.get(machine.name);
  return { machine, seats: found?.seats ?? [], queued: found?.queued ?? 0 };
}

/** Whether a machine has the harness installed, by the name its setup entry carries. */
function hasHarness(machine: MachineRecord, harness: string): boolean {
  return machine.setup.some((entry) => entry.kind === "harness" && entry.name === harness && entry.installed);
}

/** A seat matches when every seat filter given holds for that one seat. */
function seatMatches(seat: Seat, filters: MachineFilters): boolean {
  return (
    (filters.division === undefined || seat.division?.toLowerCase() === filters.division) &&
    (filters.agent === undefined || seat.agent.toLowerCase() === filters.agent) &&
    (filters.task === undefined || (seat.task?.toLowerCase().includes(filters.task) ?? false))
  );
}

/** Every machine with its seats, narrowed by the filters; a filter on a seat keeps the machines that have one. */
export function listMachineViews(filters: MachineFilters, deps: MachineDeps): MachineView[] {
  const seated = seatsByMachine(deps);
  const bySeat = filters.division !== undefined || filters.agent !== undefined || filters.task !== undefined;
  return listMachines()
    .map((machine) => viewOf(machine, seated))
    .filter((view) => filters.harness === undefined || hasHarness(view.machine, filters.harness))
    .filter((view) => !bySeat || view.seats.some((seat) => seatMatches(seat, filters)));
}

export function getMachineView(name: string, deps: MachineDeps): MachineView | undefined {
  const machine = readMachine(name);
  return machine ? viewOf(machine, seatsByMachine(deps)) : undefined;
}

const NOT_FOUND = (name: string): MachineFailure => ({
  ok: false,
  code: "not_found",
  message: `There is no machine called ${name}. machines list shows the ones there are.`,
});

export async function addMachine(
  input: MachineAddInput,
  by: string,
  deps: MachineDeps,
): Promise<MachineResult<{ machine: MachineRecord }>> {
  const stamp: Stamp = { by, at: deps.now() };
  const built = buildMachine(input, stamp);
  if ("error" in built) {
    return { ok: false, code: "refused", message: built.error };
  }
  return changeMachine<MachineResult<{ machine: MachineRecord }>>(input.name, (current, { servers, nodeOwner }) => {
    if (current) {
      return {
        result: {
          ok: false,
          code: "exists",
          message:
            current.kind === "damaged"
              ? `There is already a record called ${input.name} that no longer passes the checks. Remove it, then add the machine again.`
              : `There is already a machine called ${input.name}. Use update to change it.`,
        },
      };
    }
    const owner = input.kind === "sidekick" ? nodeOwner(input.nodeId) : undefined;
    if (owner) {
      return {
        result: {
          ok: false,
          code: "exists",
          message: `That computer is already in the list as ${owner}. Use that name, or remove it first to give the computer another.`,
        },
      };
    }
    if (servers >= MAX_MACHINES) {
      return {
        result: {
          ok: false,
          code: "full",
          message: `The list holds ${MAX_MACHINES} servers and computers, the most it takes. Remove one that is no longer used, then add this one.`,
        },
      };
    }
    return { write: built, result: { ok: true, machine: built } };
  });
}

export async function updateMachine(
  input: MachineUpdateInput,
  by: string,
  deps: MachineDeps,
): Promise<MachineResult<{ machine: MachineRecord; changed: string[] }>> {
  const stamp: Stamp = { by, at: deps.now() };
  return changeMachine<MachineResult<{ machine: MachineRecord; changed: string[] }>>(
    input.name,
    (current, { nodeOwner }) => {
      if (!current) {
        return { result: NOT_FOUND(input.name) };
      }
      const next = applyMachineUpdate(current, input, stamp);
      if ("error" in next) {
        return { result: { ok: false, code: "refused", message: next.error } };
      }
      if (input.nodeId !== undefined) {
        const owner = nodeOwner(input.nodeId);
        if (owner && owner !== current.name) {
          return {
            result: {
              ok: false,
              code: "exists",
              message: `That computer is already in the list as ${owner}. Use that name, or remove it first to give the computer another.`,
            },
          };
        }
      }
      return { write: next, result: { ok: true, machine: next, changed: changedFields(input) } };
    },
  );
}

export async function setMachineSeatLimit(
  name: string,
  limit: number | null,
  by: string,
  deps: MachineDeps,
): Promise<MachineResult<{ machine: MachineRecord; previousLimit: number | null; seatLimit: number | null }>> {
  const stamp: Stamp = { by, at: deps.now() };
  return changeMachine<
    MachineResult<{ machine: MachineRecord; previousLimit: number | null; seatLimit: number | null }>
  >(name, (current) => {
    if (!current) {
      return { result: NOT_FOUND(name) };
    }
    const next = applyMachineSeatLimit(current, limit, stamp);
    if ("error" in next) {
      return { result: { ok: false, code: "refused", message: next.error } };
    }
    return {
      write: next,
      result: {
        ok: true,
        machine: next,
        previousLimit: current.seatLimit ?? null,
        seatLimit: next.seatLimit ?? null,
      },
    };
  });
}

export async function removeMachine(
  name: string,
  deps: MachineDeps,
): Promise<MachineResult<{ name: string; activeSeats: number }>> {
  if (name === LOCAL_MACHINE_NAME) {
    return {
      ok: false,
      code: "refused",
      message: `${LOCAL_MACHINE_NAME} is this installation's own machine and cannot be removed.`,
    };
  }
  const activeSeats = seatsByMachine(deps).get(name)?.seats.length ?? 0;
  let removedSidekickNodeId: string | undefined;
  const result = await changeMachine<MachineResult<{ name: string; activeSeats: number }>>(name, (current) => {
    if (!current) {
      return { result: NOT_FOUND(name) };
    }
    if (current.kind === "sidekick") {
      removedSidekickNodeId = current.nodeId;
    }
    return { remove: true, result: { ok: true, name, activeSeats } };
  });
  if (result.ok && removedSidekickNodeId) {
    revokeOrdinaryHarnessComputerConsentForComputer({ nodeId: removedSidekickNodeId });
    try {
      const { getAcpSessionManager } = await import("../acp/control-plane/manager.js");
      await getAcpSessionManager().endOrdinaryHarnessSessionsOnComputer({
        nodeId: removedSidekickNodeId,
        reason: "machine-removed",
      });
    } catch {
      // Best-effort: runtime authorization and warm-handle checks also fail closed.
    }
  }
  return result;
}
