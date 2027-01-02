/** The board a lock answer shows: who holds and who waits, in queue order. */

import { queuePosition } from "./decide.js";
import type { LockRow } from "./types.js";

export type LockBoardEntry = Pick<
  LockRow,
  | "id"
  | "resource"
  | "kind"
  | "seats"
  | "state"
  | "sessionKey"
  | "agentId"
  | "arcTeam"
  | "task"
  | "reason"
  | "wakeMode"
  | "startBy"
  | "passedOver"
  | "passedOverAt"
> & { expiresAt: number; position?: number };

export function boardOf(rows: readonly LockRow[]): LockBoardEntry[] {
  return rows.map((row) => ({
    id: row.id,
    resource: row.resource,
    kind: row.kind,
    ...(row.seats === undefined ? {} : { seats: row.seats }),
    state: row.state,
    sessionKey: row.sessionKey,
    agentId: row.agentId,
    ...(row.arcTeam ? { arcTeam: row.arcTeam } : {}),
    ...(row.task ? { task: row.task } : {}),
    reason: row.reason,
    wakeMode: row.wakeMode,
    expiresAt: row.expiresAt,
    ...(row.startBy === undefined ? {} : { startBy: row.startBy }),
    ...(row.passedOver === undefined ? {} : { passedOver: row.passedOver }),
    ...(row.passedOverAt === undefined ? {} : { passedOverAt: row.passedOverAt }),
    ...(row.state === "waiting" ? { position: queuePosition(rows, row.id) } : {}),
  }));
}

/** The rows as they stand after `changed` replaced theirs, ended rows left out. */
export function mergeLockRows(rows: readonly LockRow[], changed: readonly LockRow[]): LockRow[] {
  const byId = new Map(changed.map((row) => [row.id, row]));
  return rows.map((row) => byId.get(row.id) ?? row).filter((row) => row.state !== "ended");
}
