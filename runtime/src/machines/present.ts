/**
 * A machine as the tool shows it to a model: times as ISO strings, a seat's
 * time left in minutes, nothing the model has to convert. Pure.
 *
 * Two forms. `get` shows the whole record. `list` shows a short form, so the
 * answer stays small however many machines there are: setup as the names and
 * whether each is installed and signed in, notes clipped (and said to be),
 * and at most a few seats for each machine with the count of the rest.
 */

import { truncateForModel } from "../infra/truncate-for-model.js";
import type { MachineView, Seat } from "./service.js";
import type { MachineRecord, Room, SetupEntry } from "./types.js";

/** Notes in a list; `get` has them whole. */
export const LIST_NOTES_CHARS = 160;
/** Seats shown for each machine in a list; `get` has them all. */
export const LIST_SEATS = 10;

function iso(at: number): string {
  return new Date(at).toISOString();
}

function setupForModel(entry: SetupEntry) {
  return {
    name: entry.name,
    kind: entry.kind,
    installed: entry.installed,
    ...(entry.signedIn === undefined ? {} : { signedIn: entry.signedIn }),
    ...(entry.version ? { version: entry.version } : {}),
    checkedAt: iso(entry.checkedAt),
    checkedBy: entry.checkedBy,
  };
}

function shortSetup(entry: SetupEntry) {
  return {
    name: entry.name,
    kind: entry.kind,
    installed: entry.installed,
    ...(entry.signedIn === undefined ? {} : { signedIn: entry.signedIn }),
  };
}

function roomForModel(room: Room) {
  return {
    ...(room.memoryMb === undefined ? {} : { memoryMb: room.memoryMb }),
    ...(room.diskFreeMb === undefined ? {} : { diskFreeMb: room.diskFreeMb }),
    ...(room.cores === undefined ? {} : { cores: room.cores }),
    measuredAt: iso(room.measuredAt),
    measuredBy: room.measuredBy,
  };
}

export function seatForModel(seat: Seat, now: number) {
  return {
    claimId: seat.claimId,
    session: seat.session,
    ...(seat.sessionLabel ? { sessionLabel: seat.sessionLabel } : {}),
    agent: seat.agent,
    ...(seat.division ? { division: seat.division } : {}),
    ...(seat.task ? { task: seat.task } : {}),
    reason: seat.reason,
    kind: seat.kind,
    expiresAt: iso(seat.expiresAt),
    expiresInMinutes: Math.max(0, Math.round((seat.expiresAt - now) / 6_000) / 10),
  };
}

/** What a record is called and, for a damaged one, what is wrong; nothing a damaged row stored. */
function identity(machine: MachineRecord) {
  return machine.kind === "damaged"
    ? { name: machine.name, kind: "damaged" as const, damaged: machine.damage }
    : { name: machine.name, kind: machine.kind };
}

/**
 * The record itself, whole. `withKeyRef` is for `get`, which builds the
 * command from it.
 */
export function machineForModel(machine: MachineRecord, options: { withKeyRef: boolean }) {
  const provenance = machine.provenance;
  return {
    ...identity(machine),
    ...(machine.kind === "ssh"
      ? {
          host: machine.address.host,
          port: machine.address.port,
          user: machine.address.user,
          ...(options.withKeyRef ? { keyRef: machine.address.keyRef } : {}),
        }
      : {}),
    ...(machine.kind === "sidekick" ? { node: machine.nodeId } : {}),
    setup: machine.setup.map(setupForModel),
    ...(machine.room ? { room: roomForModel(machine.room) } : {}),
    ...(machine.seatLimit !== undefined ? { seatLimit: machine.seatLimit } : {}),
    ...(machine.notes ? { notes: machine.notes } : {}),
    ...(provenance
      ? {
          createdBy: provenance.createdBy,
          createdAt: iso(provenance.createdAt),
          updatedBy: provenance.updatedBy,
          updatedAt: iso(provenance.updatedAt),
        }
      : {}),
  };
}

/** `get`'s answer for a machine: the whole record and every seat. */
export function viewForModel(view: MachineView, now: number) {
  return {
    ...machineForModel(view.machine, { withKeyRef: true }),
    seats: view.seats.map((seat) => seatForModel(seat, now)),
    ...(view.queued > 0 ? { queued: view.queued } : {}),
  };
}

/** `list`'s answer for a machine: the short form, with the notes clipped and said to be, and a bounded number of seats. */
export function shortViewForModel(view: MachineView, now: number) {
  const machine = view.machine;
  const room = machine.room;
  return {
    ...identity(machine),
    ...(machine.kind === "ssh"
      ? { host: machine.address.host, port: machine.address.port, user: machine.address.user }
      : {}),
    ...(machine.kind === "sidekick" ? { node: machine.nodeId } : {}),
    setup: machine.setup.map(shortSetup),
    ...(room
      ? {
          room: {
            ...(room.memoryMb === undefined ? {} : { memoryMb: room.memoryMb }),
            ...(room.diskFreeMb === undefined ? {} : { diskFreeMb: room.diskFreeMb }),
            ...(room.cores === undefined ? {} : { cores: room.cores }),
            measuredAt: iso(room.measuredAt),
          },
        }
      : {}),
    ...(machine.notes
      ? {
          notes: truncateForModel(machine.notes, LIST_NOTES_CHARS, {
            what: "note",
            howToGetTheRest: "machines get has the whole record.",
          }),
        }
      : {}),
    seatCount: view.seats.length,
    ...(machine.seatLimit !== undefined ? { seatLimit: machine.seatLimit } : {}),
    seats: view.seats.slice(0, LIST_SEATS).map((seat) => seatForModel(seat, now)),
    ...(view.seats.length > LIST_SEATS ? { moreSeats: view.seats.length - LIST_SEATS } : {}),
    ...(view.queued > 0 ? { queued: view.queued } : {}),
  };
}
