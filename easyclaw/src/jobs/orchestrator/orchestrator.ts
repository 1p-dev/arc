/**
 * The orchestration loop, as one door.
 *
 * The module was 1,930 lines carrying six responsibilities, and it is now six
 * modules beside this one. This file stays the entry point so no consumer had
 * to churn: the plugin's boot wiring, the job RPCs, the agent-tool registrar
 * and every suite still import from here, and the plugin-sdk seam still
 * re-exports these four names and two types.
 *
 * The split is by responsibility, bodies verbatim by line range:
 *
 *   timings.ts        the cadence, the thresholds and the dispatcher type
 *   attention.ts      raising, clearing and passing up operator attention
 *   task-recovery.ts  putting stuck work back on the board, or parking it
 *   resume.ts         the guarded server-side coordinator resume
 *   health-check.ts   the stuck-claim classifier, the zombie reaper, checkJob
 *   service.ts        startup recovery, the poll timer, the end-of-job turns
 *
 * `orchestrator.surface.test.ts` asserts this list EXACTLY -- a split's
 * characteristic failure is a private helper becoming exported because a
 * sibling needs it, and neither the seam-parity test nor the import-graph
 * budget can see that.
 */

export { classifyStuckClaim, checkJob } from "./health-check.js";
export { resumeJob } from "./resume.js";
export { createOrchestrationService } from "./service.js";
export type { OrchestrationServiceDeps } from "./service.js";
export type { SubagentRun } from "./timings.js";
