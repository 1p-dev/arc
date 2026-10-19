/**
 * Whether this process can open a Memory Space path relative to an open
 * descriptor (`memory-space-safe-open.ts`): Linux with /proc mounted, where
 * `/proc/self/fd/<fd>/<name>` opens `name` in the directory open as `fd`.
 */

import { closeSync, constants, fstatSync, openSync, statSync } from "node:fs";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isMissingPathError } from "./memory-space-safe-path.js";

/** The path through which the directory open as `fd` is listed, or its entry `name` is opened. */
export function descriptorPath(fd: number, name?: string): string {
  return name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`;
}

const log = createSubsystemLogger("memory-space-safe-open");

/** Logged once when a Linux process cannot open relative to a descriptor and falls back to checked paths. */
export const DESCRIPTOR_WALK_UNAVAILABLE_EVENT = "memory-space-descriptor-walk-unavailable";

let descriptorWalk: boolean | undefined;

/**
 * True when this process can open relative to a descriptor: Linux with /proc
 * mounted. Only a definite answer is kept: not Linux, no /proc, or a
 * descriptor path that names something else. A probe that fails for a reason
 * that can pass (EMFILE while the descriptor table is full, ENOMEM) answers
 * false for this call alone, since an unproved walk is never taken, and the
 * next call probes again; it used to keep that answer, and a Linux process
 * that once ran out of descriptors read by path for the rest of its life.
 */
export function descriptorWalkAvailable(): boolean {
  if (descriptorWalk !== undefined) {
    return descriptorWalk;
  }
  const probed = probeDescriptorWalk();
  if (probed === "unsettled") {
    return false;
  }
  descriptorWalk = probed;
  return probed;
}

/** Logged when a probe fails for a reason that can pass; this call reads by path and the next probes again. */
export const DESCRIPTOR_WALK_UNSETTLED_EVENT = "memory-space-descriptor-walk-unsettled";

function probeDescriptorWalk(): boolean | "unsettled" {
  if (process.platform !== "linux") {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync("/", constants.O_RDONLY);
    const opened = fstatSync(fd);
    const named = statSync(descriptorPath(fd));
    if (opened.dev === named.dev && opened.ino === named.ino) {
      return true;
    }
    log.warn(
      `evt=${DESCRIPTOR_WALK_UNAVAILABLE_EVENT} reason=identity_mismatch; Memory Space reads fall back to checked paths`,
    );
    return false;
  } catch (error) {
    // `/` was opened, so a missing descriptor path means /proc is not mounted.
    if (fd !== undefined && isMissingPathError(error)) {
      log.warn(
        `evt=${DESCRIPTOR_WALK_UNAVAILABLE_EVENT} reason=no_proc; Memory Space reads fall back to checked paths`,
      );
      return false;
    }
    log.debug(
      `evt=${DESCRIPTOR_WALK_UNSETTLED_EVENT} reason=${(error as NodeJS.ErrnoException | undefined)?.code ?? "unknown"}`,
    );
    return "unsettled";
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

/** Force the checked-path fallback (false) or the descriptor walk (true); undefined probes again. */
export const __testing = {
  setDescriptorWalk(value: boolean | undefined): void {
    descriptorWalk = value;
  },
};
