/**
 * Instantiates the Sidekick place for a paired computer: `SidekickWindowsPlace` when its Sidekick reports Windows,
 * else `SidekickPosixPlace` (Linux, macOS, WSL, or unknown/disconnected). Kept separate from `place-for.ts` so the
 * start target's graph never pulls in the place implementations or the harness-permissions index (`place-for.test.ts`).
 */

import { platformOf } from "../../../machines/platform.js";
import { SidekickPosixPlace, type SidekickPlaceDeps } from "./sidekick-posix-place.js";
import { SidekickWindowsPlace } from "./sidekick-windows-place.js";

/** A computer paired through Sidekick, as a place: always carries a remote key-file sink. */
export type SidekickPlace = SidekickPosixPlace | SidekickWindowsPlace;

export function sidekickPlace(computer: { name: string; nodeId: string }, deps: SidekickPlaceDeps): SidekickPlace {
  return platformOf(deps.facts(computer.nodeId).platform) === "windows"
    ? new SidekickWindowsPlace(computer, deps)
    : new SidekickPosixPlace(computer, deps);
}
