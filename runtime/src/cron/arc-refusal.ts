import type { RefusedArcCheck } from "../agents/harness-permissions/index.js";
import type { CronRunOutcome } from "./types.js";

/**
 * The outcome of a scheduled run the check of its agent's harness settings refused, before anything of it started.
 *
 * Only a failed read is `agent-settings-unreadable`, which the scheduler tries again (`service/settings-retry.ts`).
 * A setting that was read and says no, a read-only agent or a harness this build does not run, stays refused until
 * somebody changes it.
 */
export function refusedByArcCheck(
  check: RefusedArcCheck,
): Pick<CronRunOutcome, "error" | "errorKind" | "readOnlyAgent"> & { status: "error" } {
  if (check.code === "harness_read_only_unsupported") {
    return {
      status: "error",
      error: check.error,
      errorKind: "read-only-agent",
      readOnlyAgent: { agentId: check.agentId, codingApp: check.codingApp },
    };
  }
  if (check.readFailed) {
    return {
      status: "error",
      error: check.busy ? check.error : `Arc couldn't read ${check.agentId}'s settings, so the task did not run.`,
      errorKind: "agent-settings-unreadable",
    };
  }
  return { status: "error", error: check.error };
}
