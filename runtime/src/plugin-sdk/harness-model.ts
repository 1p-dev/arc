// Public plugin-SDK surface for coding-harness model selection.
//
// Harnesses bypass Player One's ordinary model dispatch, so runtime and plugin
// diagnostics must share both the router/catalogue selection and the
// harness-native model-id translation.

export { resolveHarnessModel } from "../agents/harness-model.js";
export { harnessModelIdFor } from "../catalog/curated-models.js";
