/**
 * Sharing's one start, called once from the gateway's route registration
 * (`gateway/player-one-http/routes.ts`), before the instance transfer
 * component is built so the files consumer is registered in time. Idempotent
 * for an in-process restart.
 *
 * It registers the expiry sweep, starts the presence listener, and, a little
 * after boot, pulls the roster of every live share this instance is a member
 * of from its owner, four at a time (finding 3: a member that was off while a
 * roster moved learns it on its own). Files-and-wake's `installShareFiles()`
 * is called here (U7): the share-files transfer consumer, its hooks and the
 * wake timer, registered before the transfer component is built.
 */

import { db, type Row } from "../a2a/store/rows.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { installShareFiles, uninstallShareFiles } from "./files/install.js";
import { startSharePresence } from "./presence.js";
import { refreshLiveReadonlyCopy } from "./readonly/arm.js";
import { startReadonlyLive } from "./readonly/live.js";
import { pullRosterFromOwner } from "./roster-receive.js";
import { registerShareSweep } from "./sweep.js";

const log = createSubsystemLogger("sharing");

const BOOT_PULL_DELAY_MS = 30_000;

let stops: Array<() => void> | null = null;

async function pullLiveMemberRosters(): Promise<void> {
  const localIds = (
    db()
      .prepare("SELECT local_id FROM shares WHERE role = 'member' AND state = 'active' AND kind = 'files'")
      .all() as Row[]
  ).map((row) => String(row.local_id));
  for (let index = 0; index < localIds.length; index += 4) {
    await Promise.all(localIds.slice(index, index + 4).map((localId) => pullRosterFromOwner(localId, Date.now())));
  }
}

export function installSharing(): void {
  if (stops) {
    return;
  }
  stops = [];
  try {
    installShareFiles();
    stops.push(uninstallShareFiles);
  } catch (error) {
    log.warn(`evt=share-files-install-failed: ${String(error)}`);
  }
  try {
    stops.push(registerShareSweep());
  } catch (error) {
    log.warn(`evt=share-sweep-register-failed: ${String(error)}`);
  }
  stops.push(startSharePresence());
  // A Live read-only copy is taken again after each turn in its chat.
  stops.push(startReadonlyLive((localId) => refreshLiveReadonlyCopy(localId)));
  const timer = setTimeout(() => {
    void pullLiveMemberRosters().catch((error: unknown) => {
      log.warn(`evt=share-boot-pull-failed: ${String(error)}`);
    });
  }, BOOT_PULL_DELAY_MS);
  timer.unref?.();
  stops.push(() => clearTimeout(timer));
}

/** For a restart in one process, and for tests. */
export function uninstallSharing(): void {
  for (const stop of stops ?? []) {
    stop();
  }
  stops = null;
}
