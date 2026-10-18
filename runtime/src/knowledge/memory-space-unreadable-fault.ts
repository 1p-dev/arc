/**
 * A Memory Space file or folder the gateway may not read, as a fault of that
 * Space alone.
 *
 * The pending-work check and the sleep readers report a failed read as one of
 * the `*_unreadable` codes below, with the OS error as its cause. Unclassified,
 * those reached the global Engram fail-safe: every Space's runs aborted and a
 * 24 h cooldown, and seven in a row disabled sleep everywhere (the #342 class).
 * But an agent with a shell in its own Space can cause three of the causes by
 * itself: `chmod` gives EACCES (or EPERM), and a tree deep enough gives
 * ENAMETOOLONG. Those say something about that Space, not about the gateway, so
 * they are `memory_space` and `transient`: the Space is parked for its own
 * backed-off cooldown, the fault stays retryable once someone fixes it, and the
 * systemic counter still pauses every Space if several fail the same way. Any
 * other cause (EIO, EMFILE, ENFILE) can be the machine's, and stays
 * unclassified, so it still takes the global path.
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

/** The OS errors a Space's own agent can cause on its files. */
export const SPACE_LOCAL_READ_ERRORS: ReadonlySet<string> = new Set(["EACCES", "EPERM", "ENAMETOOLONG"]);

/** `error` as a transient fault of the Space `slug`, or null when it is not a Space-local read failure. */
export function spaceLocalUnreadableFault(slug: string, error: unknown): MemorySpaceTransientFaultError | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const machineCode = error.message.split(":", 1)[0] ?? "";
  const cause = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  if (!MEMORY_SPACE_UNREADABLE_CODES.has(machineCode) || !cause || !SPACE_LOCAL_READ_ERRORS.has(cause)) {
    return null;
  }
  const tooLong = cause === "ENAMETOOLONG";
  return new MemorySpaceTransientFaultError(
    {
      category: "target_access",
      code: "memory_space_unreadable",
      reason: tooLong
        ? `Memory Space ${slug} has a path too deep for the gateway to open (${machineCode}, ${cause}).`
        : `Memory Space ${slug} has a file or folder the gateway may not read (${machineCode}, ${cause}).`,
      remediation: tooLong
        ? "Move the deeply nested folders in the Memory Space closer to its root. Sleep for this Space resumes when its cooldown lapses or an operator clears it."
        : "Give the gateway read and search permission on the Memory Space's files and folders again. Sleep for this Space resumes when its cooldown lapses or an operator clears it.",
    },
    { cause: error },
  );
}
