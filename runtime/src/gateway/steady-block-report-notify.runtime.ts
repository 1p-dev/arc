// Loaded only when `infra/steady-block-profiler.ts` writes a report (`player-one-boot.ts`): keeps boot's static graph
// free of journal, session-lookup and wait-wake modules.
export { notifySteadyBlockReport } from "./steady-block-report-notify.js";
