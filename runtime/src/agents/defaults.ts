// Defaults for agent metadata when upstream does not supply them.
//
// There is no default MODEL, and no default PROVIDER. Which model a turn runs
// on is the Model Router's answer (agents/routing/router.ts): the chat's pin,
// then routing, then the connected providers' recommended catalogue rows. With
// no provider connected there is no model, and nothing here stands in for one.
// A bare model id (no `provider/`) resolves through the catalogue
// (resolveBareModelRef in agents/model-selection.ts).

// Conservative fallback used when model metadata is unavailable.
export const DEFAULT_CONTEXT_TOKENS = 200_000;
