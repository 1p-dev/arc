// Defaults for agent metadata when upstream does not supply them.
//
// Last-resort fallback only. The runtime experience is driven by the
// agency-agent plugin: onboarding writes a real model id to
// `agents.defaults.model.primary` at first connection, and the plugin's
// curated Anthropic catalogue (plugin/src/anthropic-catalog.ts) controls
// what the picker shows. This constant only fires when the resolver
// cannot parse the user's primary, the default provider is configured,
// and no implicit-safe provider has any models -- a true edge case on a
// plugin-managed install. Bump alongside the curated flagship so
// degenerate configs land on a current model.
export const DEFAULT_PROVIDER = "anthropic";
export const DEFAULT_MODEL = "claude-opus-4-8";
// Conservative fallback used when model metadata is unavailable.
export const DEFAULT_CONTEXT_TOKENS = 200_000;
