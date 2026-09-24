// Defaults for agent metadata when upstream does not supply them.
//
// There is no default MODEL. Which model a turn runs on is the Model Router's
// answer (agents/routing/router.ts): the chat's pin, then routing, then the
// connected providers' recommended catalogue rows. With no provider connected
// there is no model, and nothing here stands in for one.
//
// The provider a BARE model id (one with no `provider/`) is read against when
// it is parsed. It names no model. It stays until bare-id inference reads the
// catalogue instead.
export const DEFAULT_PROVIDER = "anthropic";
// Conservative fallback used when model metadata is unavailable.
export const DEFAULT_CONTEXT_TOKENS = 200_000;
