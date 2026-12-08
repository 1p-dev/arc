/**
 * Who may start or discard an agent backup export (`backup_export`, `backup_export_discard`):
 * thin wrapper over the shared inside-turn gate (`backup-turn-gate.ts`, D-1207).
 */

import {
  backupTurnRefusal,
  type BackupTurnAction,
  type BackupTurnContext,
  type BackupTurnGateDeps,
  type BackupTurnRefusal,
} from "./backup-turn-gate.js";

export type ExportTurnContext = BackupTurnContext;
export type ExportTurnRefusal = BackupTurnRefusal;
export type ExportTurnGateDeps = BackupTurnGateDeps;

const EXPORT_TURN_ACTION: BackupTurnAction = {
  verb: "start or discard a backup export",
  noun: "backup export",
};

/**
 * Why this call may not start or discard a backup export, or null when it may.
 * Fails closed on a missing caller, non-owner sender, harness agent, missing turn
 * or any outside/hosted/passed-on/shared turn.
 */
export function exportTurnRefusal(ctx: ExportTurnContext, deps: ExportTurnGateDeps = {}): ExportTurnRefusal | null {
  return backupTurnRefusal(ctx, EXPORT_TURN_ACTION, deps);
}
