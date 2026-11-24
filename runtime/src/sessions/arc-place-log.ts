import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../canon/config-path.js";
import { readJsonFile, writeJsonAtomic } from "../infra/json-files.js";
import type { ArcPlaceFrom } from "./arc-place.js";

/**
 * The record of each place (`teammate action=place`): one file per batch, named
 * by its id, holding where each session was and where it went, so the batch can
 * be undone. Kept under the state directory (`<state>/arc/places/<id>.json`),
 * never pruned: a batch is a few kilobytes and the operator's own record.
 */

export type ArcPlaceMode = "detach" | "attach";

export type ArcPlaceRecordEntry = {
  sessionKey: string;
  /** Where it was: its manager (null for a top-level chat), division and role. */
  from: { manager: string | null; division: string | null; role: string | null };
  /** Where it went: its manager (null when detached) and division. */
  to: { manager: string | null; division: string | null };
};

export type ArcPlaceRecord = {
  placeId: string;
  mode: ArcPlaceMode;
  /** The session that placed them. */
  by: string;
  at: string;
  entries: ArcPlaceRecordEntry[];
  /** The batch this one undid, when it is an undo. */
  undoes?: string;
  /** The batch that undid this one, once every entry is undone. */
  undoneBy?: string;
  /** The entries undone so far, each by the undo batch that did it: an undo that left some is run again for the rest. */
  undone?: Record<string, string>;
  /** The chat folder the batch filed its sessions into. */
  chatFolder?: string;
};

/** An id this module made: anything else is never read as a path. */
const PLACE_ID = /^pl-[0-9a-f]{12}$/;

export function isArcPlaceId(value: string): boolean {
  return PLACE_ID.test(value);
}

export function newArcPlaceId(): string {
  return `pl-${randomBytes(6).toString("hex")}`;
}

function recordPath(placeId: string, stateDir: string): string {
  if (!isArcPlaceId(placeId)) {
    throw new Error(`not a place id: ${placeId}`);
  }
  return path.join(stateDir, "arc", "places", `${placeId}.json`);
}

export async function writeArcPlaceRecord(record: ArcPlaceRecord, stateDir = resolveStateDir()): Promise<void> {
  await writeJsonAtomic(recordPath(record.placeId, stateDir), record, { trailingNewline: true });
}

/** The record of a batch, or undefined when the id is not one or no batch has it. */
export async function readArcPlaceRecord(
  placeId: string,
  stateDir = resolveStateDir(),
): Promise<ArcPlaceRecord | undefined> {
  if (!isArcPlaceId(placeId)) {
    return undefined;
  }
  const record = await readJsonFile<ArcPlaceRecord>(recordPath(placeId, stateDir));
  return record && record.placeId === placeId && Array.isArray(record.entries) ? record : undefined;
}

/** The entry a detach records. */
export function detachedEntry(sessionKey: string, from: ArcPlaceFrom): ArcPlaceRecordEntry {
  return { sessionKey, from, to: { manager: null, division: from.division } };
}

/**
 * The id of the latest batch that placed a session, by its time: an undo puts
 * back only what its own batch did last, never a place another batch made since.
 */
export async function latestArcPlaceOf(sessionKey: string, stateDir = resolveStateDir()): Promise<string | undefined> {
  const dir = path.join(stateDir, "arc", "places");
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  let latest: { placeId: string; at: string } | undefined;
  for (const name of names) {
    const placeId = name.replace(/\.json$/, "");
    const record = await readArcPlaceRecord(placeId, stateDir);
    if (!record?.entries.some((entry) => entry.sessionKey === sessionKey)) {
      continue;
    }
    if (!latest || record.at > latest.at || (record.at === latest.at && placeId > latest.placeId)) {
      latest = { placeId, at: record.at };
    }
  }
  return latest?.placeId;
}
