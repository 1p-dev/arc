// The one restart a full restore needs.
//
// Replacing open SQLite files or the live config in a running process is
// unsafe, and database handles held by modules must not survive, so the boot
// step (boot-restore.ts) runs in a FRESH process, never an in-process restart.
//
// How that fresh process comes about depends on where Player One runs:
//   - Kubernetes tenants and Docker Compose: `ops/deploy/start.sh` is PID 1,
//     starts Node in the background with PLAYER_ONE_NO_RESPAWN=1 and exits when
//     Node does, so the container restarts (restartPolicy Always; compose
//     `restart: unless-stopped`). The restore asks the run loop to end the
//     process on this restart (`requireFreshProcessOnRestart`).
//   - systemd, launchd, Scheduled Tasks: the service supervisor relaunches.
//   - An unsupervised run: the run loop respawns a detached child.
//   - An unsupervised run with respawn disabled: nothing can relaunch it, so
//     the restore waits for the operator to restart Player One; the journal is
//     applied on whichever boot comes next.
//
// Plan: private-repo/1p/plans/backup-restore/sections/03-full-export-import.md ("Restore", step 4; Unknowns 1).

/** How the restart will happen: by itself, or when the operator restarts Player One. */
export type RestoreRestartMode = "restarting" | "manual";

/** Time the Restore tab has to show "restarting" before the connection drops. */
const RESTORE_RESTART_DELAY_MS = 3_000;

/** Asks for the fresh-process restart that finishes a staged full restore. */
export async function requestRestoreRestart(importId: string): Promise<RestoreRestartMode> {
  const { canRestartWithFreshProcess, requireFreshProcessOnRestart } = await import("../infra/process-respawn.js");
  if (!canRestartWithFreshProcess()) {
    return "manual";
  }
  requireFreshProcessOnRestart(`backup restore ${importId}`);
  const { scheduleGatewaySigusr1Restart } = await import("../infra/restart.js");
  scheduleGatewaySigusr1Restart({ delayMs: RESTORE_RESTART_DELAY_MS, reason: `backup restore ${importId}` });
  return "restarting";
}
