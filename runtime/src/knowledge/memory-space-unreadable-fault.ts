/**
 * A Memory Space file or folder the gateway could not read, as a fault of that
 * Space alone.
 *
 * The pending-work check and the sleep readers report a failed read as one of
 * the `*_unreadable` codes below, with the OS error as its cause. Unclassified,
 * those reached the global Engram fail-safe: every Space's runs aborted and a
 * 24 h cooldown, and seven in a row disabled sleep everywhere (the #342 class).
 * An agent with a shell in its own Space can cause most of the causes by
 * itself, and the list of those kept proving short: `chmod` gives EACCES or
 * EPERM, a deep tree ENAMETOOLONG, a write lease on a file EAGAIN at once, a
 * sparse file EFBIG (`memory-space-bounded-read.ts`), and a file swapped while
 * the fallback reads it a code of the reader's own. So the rule is the other
 * way round: a reader's failure is `memory_space` and `transient` (the Space is
 * parked for its own backed-off cooldown, and retried) unless its cause is one
 * the machine produces whatever the Space holds, on `MACHINE_READ_ERRORS`,
 * which stays unclassified and takes the global path. A fault many Spaces
 * share still pauses every Space, through the systemic counter: four parked
 * with this one signature inside its window (`engram/store.ts`).
 */

import { MemorySpaceTransientFaultError } from "../memory-spaces/provider.js";

/** The reader codes a failed read is reported under; the part after a colon names the zone, file or entry. */
export const MEMORY_SPACE_UNREADABLE_CODES: ReadonlySet<string> = new Set([
  "engram_pending_inbox_entry_unreadable",
  "engram_pending_inbox_unreadable",
  "engram_pending_manifest_unreadable",
  "engram_pending_zone_unreadable",
  "engram_sleep_contract_unreadable",
  "engram_sleep_settings_unreadable",
]);

/**
 * The OS errors that say the machine is failing, not the Space: a disk error,
 * the process or system descriptor table full, the kernel out of memory, a
 * full disk, a stale network file handle.
 */
export const MACHINE_READ_ERRORS: ReadonlySet<string> = new Set([
  "EIO",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ENOSPC",
  "ESTALE",
]);

function describe(slug: string, machineCode: string, cause: string | undefined) {
  const detail = cause ? `${machineCode}, ${cause}` : machineCode;
  const resumes = "Sleep for this Space resumes when its cooldown lapses or an operator clears it.";
  if (cause === "ENAMETOOLONG") {
    return {
      reason: `Memory Space ${slug} has a path too deep for the gateway to open (${detail}).`,
      remediation: `Move the deeply nested folders in the Memory Space closer to its root. ${resumes}`,
    };
  }
  if (cause === "EFBIG") {
    return {
      reason: `Memory Space ${slug} has a file too large for the gateway to read (${detail}).`,
      remediation: `Shorten or remove the oversized file in the Memory Space. ${resumes}`,
    };
  }
  if (cause === "EACCES" || cause === "EPERM") {
    return {
      reason: `Memory Space ${slug} has a file or folder the gateway may not read (${detail}).`,
      remediation: `Give the gateway read and search permission on the Memory Space's files and folders again. ${resumes}`,
    };
  }
  return {
    reason: `Memory Space ${slug} has a file or folder the gateway could not read (${detail}).`,
    remediation: `Check that the Memory Space's files are plain files and folders the gateway can read, and that nothing holds a lock on them. ${resumes}`,
  };
}

/** `error` as a transient fault of the Space `slug`, or null when it is not a reader's failure, or is the machine's. */
export function spaceLocalUnreadableFault(slug: string, error: unknown): MemorySpaceTransientFaultError | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const machineCode = error.message.split(":", 1)[0] ?? "";
  if (!MEMORY_SPACE_UNREADABLE_CODES.has(machineCode)) {
    return null;
  }
  const cause = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (cause && MACHINE_READ_ERRORS.has(cause)) {
    return null;
  }
  return new MemorySpaceTransientFaultError(
    {
      category: "target_access",
      code: "memory_space_unreadable",
      ...describe(slug, machineCode, cause),
    },
    { cause: error },
  );
}
