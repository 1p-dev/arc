import type * as ExecBudget from "../../src/infra/resource-exec-budget.js";

/**
 * Exec admission as a host with memory to spare answers it, for a test that
 * starts real commands through the exec tool but is not about the memory
 * guard.
 *
 * `createExecTool` asks `reserveExecMemoryBudgetWithWait` before it spawns
 * anything, and admission reads the container's working set and the node's
 * MemAvailable. On a loaded runner it refuses: the tool answers
 * `details.status: "failed"` with `durationMs: 0`, "Command not started: 0 MiB
 * remains in Arc's protected exec budget", and nothing runs. So such a test
 * failed with "expected 'failed' to be 'completed'" (or 'running') on whichever
 * case met the peak, and passed alone. On 2026-11-17 check-landing's whole-tree
 * step lost a different case of `bash-tools.exec.permission-modes.test.ts` to it
 * run after run; with a memory hog beside it on cmt, 22 files that start
 * commands failed this way and all of them passed again without the hog.
 *
 * Everything else in the module stays real. Pass the factory's own
 * `importOriginal`:
 *
 *   vi.mock("../infra/resource-exec-budget.js", async (importOriginal) =>
 *     (await import("../../test/helpers/exec-admission.js")).admitEveryExec(importOriginal),
 *   );
 *
 * A test of the guard itself (`resource-exec-budget.test.ts`,
 * `resource-status-tool.test.ts`) keeps the real admission.
 */
export async function admitEveryExec(importOriginal: () => Promise<typeof ExecBudget>): Promise<typeof ExecBudget> {
  return {
    ...(await importOriginal()),
    reserveExecMemoryBudgetWithWait: async () => ({ allowed: true, budget: null }),
  };
}
