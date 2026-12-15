/**
 * A `machines` row as a record, and a record as a row's values. Pure, and the
 * place where a row is no longer trusted.
 *
 * A row can reach the store without passing the boundary (`validate.ts`): a
 * backup restored from elsewhere, a file edited by hand, a CHECK bypassed. Every
 * agent that reads a record trusts it for where to connect, so a row is read
 * back through the same readers that admitted it: its name, host, user, port and
 * key reference must come out of them unchanged, or the row is a
 * `DamagedMachine`, which has no address, builds no command and shows no stored
 * text. The free fields are read the same way and dropped when they fail, so a
 * row cannot put an oversized or invisible-character string in front of a model.
 * A paired computer's row is read the same way: its node id must come out of
 * `readNodeId` unchanged and it carries no address, or it is damaged too.
 */

import { readA2aPeerText } from "../a2a/peer-text.js";
import {
  damagedHandle,
  isReservedName,
  LOCAL_MACHINE_NAME,
  type DamagedMachine,
  type MachineRecord,
  type Room,
  SETUP_KINDS,
  type SetupEntry,
  type SetupKind,
  type SshAddress,
} from "./types.js";
import {
  isMachineRefusal,
  MACHINE_LIMITS,
  readHost,
  readKeyRef,
  readMachineName,
  readNodeId,
  readNotes,
  readPort,
  readSeatLimit,
  readSetupName,
  readUser,
} from "./validate.js";

export type Row = {
  /** The row number, which names a record whose own name cannot be shown. */
  rowid?: number;
  name: string;
  kind: string;
  host: string | null;
  port: number | null;
  user: string | null;
  key_ref: string | null;
  /** A paired computer's node id; null (or, in a row built by hand, absent) for every other kind. */
  node_id?: string | null;
  /** Optional ceiling on concurrent seats on `machine:<name>`; null (or absent) when unset. */
  seat_limit?: number | null;
  setup_json: string;
  room_json: string | null;
  notes: string;
  created_by: string;
  created_at: number;
  updated_by: string;
  updated_at: number;
};

export const COLUMNS = [
  "name",
  "kind",
  "host",
  "port",
  "user",
  "key_ref",
  "setup_json",
  "room_json",
  "notes",
  "created_by",
  "created_at",
  "updated_by",
  "updated_at",
  "node_id",
  "seat_limit",
] as const;

/** What a damaged row says of itself: fixed words, since anything stored in it is not to be trusted. */
export const DAMAGED_SENTENCE =
  "This record's name, address, key reference or computer no longer pass the checks (a restore or an edit outside Arc can do that), so it is not used. Remove it and add the machine again.";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const BY = 64;

/** Who reported, as one short line, or a stand-in when the stored text will not do. */
function readBy(value: unknown): string {
  return readA2aPeerText(value, BY) ?? "unknown";
}

function parseJson(json: string | null): unknown {
  if (json === null) {
    return undefined;
  }
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** The setup list as stored: each entry read through the setup readers, and an entry that does not read is left out. */
function parseSetup(json: string): SetupEntry[] {
  const parsed = parseJson(json);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const entries: SetupEntry[] = [];
  for (const item of parsed.slice(0, MACHINE_LIMITS.setupEntries)) {
    if (!isObject(item) || typeof item.checkedAt !== "number" || !Number.isFinite(item.checkedAt)) {
      continue;
    }
    const name = readSetupName(item.name);
    if (
      isMachineRefusal(name) ||
      !(SETUP_KINDS as readonly unknown[]).includes(item.kind) ||
      typeof item.installed !== "boolean"
    ) {
      continue;
    }
    const version =
      typeof item.version === "string" ? readA2aPeerText(item.version, MACHINE_LIMITS.versionChars) : null;
    entries.push({
      name,
      kind: item.kind as SetupKind,
      installed: item.installed,
      ...(typeof item.signedIn === "boolean" ? { signedIn: item.signedIn } : {}),
      ...(version ? { version } : {}),
      checkedAt: item.checkedAt,
      checkedBy: readBy(item.checkedBy),
    });
  }
  return entries;
}

function figure(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : undefined;
}

function parseRoom(json: string | null): Room | undefined {
  const parsed = parseJson(json);
  if (!isObject(parsed) || typeof parsed.measuredAt !== "number" || !Number.isFinite(parsed.measuredAt)) {
    return undefined;
  }
  const memoryMb = figure(parsed.memoryMb, MACHINE_LIMITS.maxMemoryMb);
  const diskFreeMb = figure(parsed.diskFreeMb, MACHINE_LIMITS.maxDiskFreeMb);
  const cores = figure(parsed.cores, MACHINE_LIMITS.maxCores);
  return {
    ...(memoryMb === undefined ? {} : { memoryMb }),
    ...(diskFreeMb === undefined ? {} : { diskFreeMb }),
    ...(cores === undefined ? {} : { cores }),
    measuredAt: parsed.measuredAt,
    measuredBy: readBy(parsed.measuredBy),
  };
}

/** Whether a row carries none of an ssh address's four parts. */
function addressless(row: Row): boolean {
  return row.host === null && row.port === null && row.user === null && row.key_ref === null;
}

/** A paired computer's node id, read back through its reader, or undefined when it does not come out unchanged. */
function readStoredNodeId(row: Row): string | undefined {
  if (row.node_id === null || row.node_id === undefined || !addressless(row)) {
    return undefined;
  }
  const nodeId = readNodeId(row.node_id);
  return isMachineRefusal(nodeId) || nodeId !== row.node_id ? undefined : nodeId;
}

/** The address of an ssh row, read back through the readers, or undefined when any part does not come out unchanged. */
function readAddress(row: Row): SshAddress | undefined {
  if (row.node_id !== null && row.node_id !== undefined) {
    return undefined;
  }
  if (row.host === null || row.port === null || row.user === null || row.key_ref === null) {
    return undefined;
  }
  const host = readHost(row.host);
  const user = readUser(row.user);
  const port = readPort(Number(row.port));
  const keyRef = readKeyRef(row.key_ref);
  if (
    isMachineRefusal(host) ||
    isMachineRefusal(user) ||
    isMachineRefusal(port) ||
    isMachineRefusal(keyRef) ||
    host !== row.host ||
    user !== row.user ||
    port !== Number(row.port) ||
    keyRef !== row.key_ref
  ) {
    return undefined;
  }
  return { host, port, user, keyRef };
}

export function fromRow(row: Row): MachineRecord {
  const room = parseRoom(row.room_json);
  const notes = readNotes(row.notes);
  const name = readMachineName(row.name);
  // A stored name that is not a valid, unreserved slug is shown as its handle, whatever it holds.
  const nameOk = !isMachineRefusal(name) && name === row.name && !isReservedName(row.name);
  const rowid = Number.isSafeInteger(Number(row.rowid)) ? Number(row.rowid) : 0;
  const rawSeatLimit =
    row.seat_limit === null || row.seat_limit === undefined ? null : readSeatLimit(Number(row.seat_limit));
  const seatLimit = typeof rawSeatLimit === "number" ? rawSeatLimit : undefined;
  const common = {
    name: nameOk ? row.name : damagedHandle(rowid),
    setup: parseSetup(row.setup_json),
    ...(room ? { room } : {}),
    notes: isMachineRefusal(notes) ? "" : notes,
    ...(seatLimit !== undefined ? { seatLimit } : {}),
    provenance: {
      createdBy: readBy(row.created_by),
      createdAt: Number(row.created_at),
      updatedBy: readBy(row.updated_by),
      updatedAt: Number(row.updated_at),
    },
  };
  const damaged = (): DamagedMachine => ({ ...common, kind: "damaged", damage: DAMAGED_SENTENCE, rowid });
  if (!nameOk) {
    return damaged();
  }
  if (row.kind === "local") {
    const bare = addressless(row) && (row.node_id === null || row.node_id === undefined);
    return row.name === LOCAL_MACHINE_NAME && bare ? { ...common, kind: "local" } : damaged();
  }
  if (row.kind === "ssh" && row.name !== LOCAL_MACHINE_NAME) {
    const address = readAddress(row);
    return address ? { ...common, kind: "ssh", address } : damaged();
  }
  if (row.kind === "sidekick" && row.name !== LOCAL_MACHINE_NAME) {
    const nodeId = readStoredNodeId(row);
    return nodeId ? { ...common, kind: "sidekick", nodeId } : damaged();
  }
  return damaged();
}

export function values(record: MachineRecord): Array<string | number | null> {
  if (record.kind === "damaged") {
    throw new Error(`machine ${record.name} is damaged and is never written back`);
  }
  const provenance = record.provenance;
  if (!provenance) {
    throw new Error(`machine ${record.name} is written without who and when`);
  }
  const address = record.kind === "ssh" ? record.address : undefined;
  return [
    record.name,
    record.kind,
    address?.host ?? null,
    address?.port ?? null,
    address?.user ?? null,
    address?.keyRef ?? null,
    JSON.stringify(record.setup),
    record.room ? JSON.stringify(record.room) : null,
    record.notes,
    provenance.createdBy,
    provenance.createdAt,
    provenance.updatedBy,
    provenance.updatedAt,
    record.kind === "sidekick" ? record.nodeId : null,
    record.seatLimit ?? null,
  ];
}
