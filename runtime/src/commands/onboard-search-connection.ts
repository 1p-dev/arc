import { connectionProviderName, describeConnectionUnavailable } from "../agents/providers/provider-access-message.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import { webSearchProviderAccess } from "../web-search/runtime.js";

/**
 * What the setup wizards (`1p onboard`, `1p configure --section web` and the
 * setup summary) say about a search provider. A search provider runs on its
 * provider's connection, made once on the Providers page, so the wizards
 * choose a provider and never ask for a key, read one from the environment or
 * write one (plan one-provider-connection, phase 4). Whether it can search is
 * the seam's live answer, the one rule "auto" uses (`webSearchProviderAccess`).
 */

type SearchProviderFacts = Pick<PluginWebSearchProviderEntry, "label" | "hint" | "connection">;

/** Whether the provider can search now: it needs no key, or its connection can serve. */
export function searchProviderReady(entry: Pick<SearchProviderFacts, "connection">, config?: PlayerOneConfig): boolean {
  return webSearchProviderAccess(entry, config).usable;
}

/** The hint beside a provider in a wizard's list. */
export function searchProviderHint(entry: SearchProviderFacts, config?: PlayerOneConfig): string {
  if (!entry.connection) {
    return `${entry.hint} · key-free`;
  }
  return searchProviderReady(entry, config) ? `${entry.hint} · connected` : entry.hint;
}

/**
 * What a wizard says about a chosen provider: what it runs on, and, when that
 * connection cannot serve, what is missing and where to fix it.
 */
export function describeSearchProviderConnection(entry: SearchProviderFacts, config?: PlayerOneConfig): string[] {
  if (!entry.connection) {
    return [`${entry.label} works without an API key.`];
  }
  const runsOn = `${entry.label} runs on your ${connectionProviderName(entry.connection)} connection.`;
  const access = webSearchProviderAccess(entry, config);
  return access.usable ? [runsOn] : [runsOn, describeConnectionUnavailable(entry.connection, access.reason)];
}
