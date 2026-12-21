/** Lazy boundary keeping ACP manager and journal/webhook reads out of `session-lifecycle-state.ts`'s static graph. */
export { maybeMarkHarnessDoneAtRunEnd } from "./harness-done-reap.js";
