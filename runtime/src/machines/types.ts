/**
 * The machines registry's vocabulary (private-repo/1p/plans/machines/
 * PLAN.md). One list per installation, stored in 1p.db's `machines` table
 * (`player-one-db/machines-schema.ts`). The list is a catalogue and nothing
 * more: it installs nothing, starts nothing and holds no seat of its own. A
 * seat on a machine is a shared claim in the lock pool on `machine:<name>`.
 *
 * Three kinds: the installation's own machine (`local`), a server reached over
 * SSH (`ssh`), and a computer paired through Sidekick (`sidekick`), reached by
 * `exec` with `host: "node"` and the node id its record holds (phase 3 of the
 * plan, "Paired computers").
 */

export const MACHINE_KINDS = ["local", "ssh", "sidekick"] as const;
export type MachineKind = (typeof MACHINE_KINDS)[number];

/**
 * The installation's own machine. It is a constant and not a seeded row, so it
 * is in the list on a database that was never written to, after a restore and
 * after a raw delete; a row is stored only once somebody records what they
 * found there (`store.ts`).
 */
export const LOCAL_MACHINE_NAME = "local";

/**
 * The lock resource that holds a machine's seats. The canon owns the name
 * (`canon/machine-seat.ts`); it is re-exported here under the names this
 * module's callers use.
 */
export { MACHINE_SEAT_RESOURCE_PREFIX as MACHINE_SEAT_PREFIX, machineSeatResource } from "../canon/machine-seat.js";

export const SETUP_KINDS = ["harness", "tool"] as const;
export type SetupKind = (typeof SETUP_KINDS)[number];

/** What was found of one harness or tool on a machine, and who looked when. */
export type SetupEntry = {
  name: string;
  kind: SetupKind;
  installed: boolean;
  signedIn?: boolean;
  version?: string;
  checkedAt: number;
  checkedBy: string;
};

/** What a machine had when last measured, and who measured it when. */
export type Room = {
  memoryMb?: number;
  diskFreeMb?: number;
  cores?: number;
  measuredAt: number;
  measuredBy: string;
};

/** How to reach a server. `keyRef` is a `vault:<item-id>` reference, never a key. */
export type SshAddress = {
  host: string;
  port: number;
  user: string;
  keyRef: string;
};

/** Who created and last changed a stored record, and when. Absent for the local machine until it is first written. */
export type MachineProvenance = {
  createdBy: string;
  createdAt: number;
  updatedBy: string;
  updatedAt: number;
};

type MachineCommon = {
  name: string;
  setup: SetupEntry[];
  room?: Room;
  notes: string;
  /** Optional ceiling on concurrent shared seats on `machine:<name>` (undefined = unset, D-95190464dc7b). */
  seatLimit?: number;
  provenance?: MachineProvenance;
};

/**
 * A row whose address, name or key reference no longer passes the boundary's
 * checks, as a restore, a tampered file or a bypassed CHECK can leave it. It
 * is read as this and never as an ssh machine, so no command is built from it
 * and nothing in it reaches a model: `damage` is a fixed sentence. Its `name`
 * is the stored one when that is a valid, unreserved name, and otherwise a
 * handle, `damaged-<rowid>`, which `remove` and `get` accept: a row whose name
 * fails the slug check could not otherwise be named at all, and no text it
 * stored is shown. A handle can never be a machine's name (`isReservedName`),
 * and a rowid is unique, so two rows never share a displayed name. It is listed,
 * marked, and can be removed; it cannot be updated (`kind` is "damaged" only in
 * memory, never stored).
 */
export type DamagedMachine = MachineCommon & { kind: "damaged"; damage: string; rowid: number };

/** What a record Player One cannot read is called: `damaged-` and its row number. */
export function damagedHandle(rowid: number): string {
  return `damaged-${rowid}`;
}

/** The row number a handle names, or undefined when the text is not a handle. */
export function damagedHandleRowid(name: string): number | undefined {
  const match = /^damaged-(\d{1,15})$/.exec(name);
  return match ? Number(match[1]) : undefined;
}

/** A name that begins `damaged-` and a digit is reserved for handles, so a machine is never mistaken for one. */
export function isReservedName(name: string): boolean {
  return /^damaged-\d/.test(name);
}

/**
 * A paired computer: the Sidekick node it is, by the node id the pairing gave
 * it (the device id), which is what `exec`'s `node` takes. Its name, its
 * connection and what its hardware is are the pairing's and the live
 * connection's to say, read when the list is, never stored here.
 */
export type SidekickMachine = MachineCommon & { kind: "sidekick"; nodeId: string };

export type MachineRecord =
  | (MachineCommon & { kind: "local" })
  | (MachineCommon & { kind: "ssh"; address: SshAddress })
  | SidekickMachine
  | DamagedMachine;

/** The most servers and paired computers the list holds (the local machine is not counted), so a list answer stays a bounded read. */
export const MAX_MACHINES = 50;

/** The local machine as it stands before anyone has recorded anything about it. */
export function defaultLocalMachine(): MachineRecord {
  return { name: LOCAL_MACHINE_NAME, kind: "local", setup: [], notes: "" };
}
