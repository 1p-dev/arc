import { RECURSIVE_FORCE_DELETE } from "./recursive-force-delete.js";
import type { ConfirmLine, ExecConfirmClass } from "./types.js";

/**
 * The commands the agent confirms itself before they run (operator ruling
 * 2026-10-20). One entry per kind: a recursive forced delete today; `find
 * -delete`, `git clean -fdx`, `chmod -R` or `dd` would each be one more entry
 * with its own detection, operands and checklist, and nothing else changes.
 */
export const EXEC_CONFIRM_CLASSES: readonly ExecConfirmClass[] = [RECURSIVE_FORCE_DELETE];

/** The first class the line hits, or null when it needs no confirmation. */
export function findExecConfirmClass(line: ConfirmLine): ExecConfirmClass | null {
  return EXEC_CONFIRM_CLASSES.find((entry) => entry.matches(line)) ?? null;
}
