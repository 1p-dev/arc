// Loaded on a write that names a wait (`service.ts`): the check reads the operator, endpoint and lock stores, which
// every importer of the journal should not load with it.
export { checkWaitRef } from "./wait-refs.js";
