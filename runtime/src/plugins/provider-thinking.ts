import { normalizeProviderId } from "../agents/provider-id.js";
import { getActivePluginRegistry } from "./runtime.js";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderPlugin,
  ProviderThinkingPolicyContext,
} from "./types.js";

function matchesProviderId(provider: ProviderPlugin, providerId: string): boolean {
  const normalized = normalizeProviderId(providerId);
  if (!normalized) {
    return false;
  }
  if (normalizeProviderId(provider.id) === normalized) {
    return true;
  }
  return (provider.aliases ?? []).some((alias) => normalizeProviderId(alias) === normalized);
}

/**
 * These three resolve against the ACTIVE plugin registry -- whatever is loaded
 * right now. `provider-runtime.ts` answers the same three questions from a
 * config/env-driven, cached resolution, and until 2026-08-16 both modules
 * exported them under identical names. Picking the wrong import changed the
 * answer with no type error and no test failure, so the "Active" prefix is
 * load-bearing: it names the difference at the call site.
 */
function resolveActiveThinkingProvider(providerId: string): ProviderPlugin | undefined {
  return getActivePluginRegistry()?.providers.find((entry) => {
    return matchesProviderId(entry.provider, providerId);
  })?.provider;
}

type ThinkingHookParams<TContext> = {
  provider: string;
  context: TContext;
};

export function resolveActiveProviderBinaryThinking(
  params: ThinkingHookParams<ProviderThinkingPolicyContext>,
) {
  return resolveActiveThinkingProvider(params.provider)?.isBinaryThinking?.(params.context);
}

export function resolveActiveProviderXHighThinking(
  params: ThinkingHookParams<ProviderThinkingPolicyContext>,
) {
  return resolveActiveThinkingProvider(params.provider)?.supportsXHighThinking?.(params.context);
}

export function resolveActiveProviderDefaultThinkingLevel(
  params: ThinkingHookParams<ProviderDefaultThinkingPolicyContext>,
) {
  return resolveActiveThinkingProvider(params.provider)?.resolveDefaultThinkingLevel?.(
    params.context,
  );
}
