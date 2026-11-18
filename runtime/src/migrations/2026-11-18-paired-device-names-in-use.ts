/**
 * Give each paired device in use its plain name, once.
 *
 * WHY. No two paired devices show one name (1p-dev/arc#101, 2026-11-17), and
 * the boot that brought that rule numbered an installation's duplicates with
 * the device that held the name first keeping it. On mai that numbered 39
 * rows, and every live device came out numbered behind its dead rows: the
 * operator's Brave was "Brave on Windows (18)" and his MacBook "Felix's
 * MacBook Air (2)". The operator ruled on 2026-11-18 that the device in use
 * keeps the plain name and the duplicates nobody uses take the numbers.
 *
 * WHAT IT DOES. Each group of devices showing one machine's name is named
 * afresh: the device in use (a Sidekick computer or browser before a browser
 * sign-in, then the most recently connected, then the newest) gets the plain
 * name, the rest numbers from 2 in that order (`infra/paired-device-names.ts`).
 *
 * WHAT IT DOES NOT. Rename a name the operator or an agent gave by hand, or the
 * runtime's own devices. Touch a device that is alone under its name and shows
 * it. Run again: the store's own rules keep the names from then on, and a
 * second boot that renamed by use would move a name between two live browsers
 * every time the other one connected last.
 *
 * WHEN IT WAITS. While paired.json is there and cannot be read: nothing is
 * written, no marker, and the next boot asks again.
 *
 * ONE synchronous write of paired.json through its owner
 * (`infra/device-pairing.ts`), inside the runner's transaction, so the marker
 * stands only when the write landed. The runner runs before the gateway takes
 * a connection, so no pairing is being written beside it.
 */

import { namePairedDevicesInUseSync } from "../infra/device-pairing.js";
import type { PlayerOneMigration } from "./types.js";

export const PAIRED_DEVICE_NAMES_IN_USE_ID = "2026-11-18-paired-device-names-in-use";

/** The stable name of the line that says how many devices were renamed. */
export const PAIRED_DEVICE_NAMES_IN_USE_EVENT = "paired_device_names_in_use";

export function createPairedDeviceNamesInUseMigration(deps: { baseDir?: string } = {}): PlayerOneMigration {
  return {
    id: PAIRED_DEVICE_NAMES_IN_USE_ID,
    introducedIn: "4.0.36",
    kind: "boot-once",
    run: ({ log }) => {
      const result = namePairedDevicesInUseSync({ write: true, baseDir: deps.baseDir });
      if (result.status === "unreadable") {
        // `deferral` answered before this; a store that went unreadable in
        // between is the next boot's to try, with no marker written.
        throw new Error("not run: devices/paired.json cannot be read");
      }
      // Device ids only: a device's name can carry its owner's.
      log.info(
        `evt=${PAIRED_DEVICE_NAMES_IN_USE_EVENT} renamed=${result.renames.length} ` +
          `devices=${result.renames.map((rename) => rename.deviceId).join(",")}: ` +
          "each paired device in use has its plain name, and the duplicates are numbered",
      );
    },
    verify: () => {
      const result = namePairedDevicesInUseSync({ write: false, baseDir: deps.baseDir });
      return result.status === "read" && result.renames.length === 0;
    },
    deferral: () =>
      namePairedDevicesInUseSync({ write: false, baseDir: deps.baseDir }).status === "unreadable"
        ? "devices/paired.json is there and cannot be read"
        : undefined,
  };
}

export const migration: PlayerOneMigration = createPairedDeviceNamesInUseMigration();
