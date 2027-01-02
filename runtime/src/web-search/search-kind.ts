import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { modelKey } from "../agents/model-key.js";
import { providerAccessStatus } from "../agents/providers/provider-access.js";
import {
  resolveKindOrder,
  type KindOrder,
  type KindRow,
  type KindStoredLists,
} from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, namedPoolProviderOrder } from "../agents/routing/kind-sources.js";
import { readKindLists, readOperatorIgnoredModelKeys, readRoutingTable } from "../agents/routing/store.js";
import { isPlayerOneTrialProvider } from "../canon/player-one-plans.js";
import { curatedDefaultFor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";

/**
 * Web search's two lists, read by the kind resolver (routable model lists
 * plan, phase 4). A row is a search provider, by its search id. The default
 * order is the plugins' own declared place (`autoDetectOrder`, which is data a
 * plugin carries, as a catalogue row does), with the operator's provider order
 * first inside the connected tier and the providers that need no key last.
 * Which row serves is decided here and nowhere else: `resolveWebSearchDefinition`
 * builds the tool from it, and `models.purposes` draws the page from it.
 *
 * A search provider whose every key the operator kept out of web search is in
 * the lower list (`kindAccountFacts`, the account's stored place), so a search
 * never runs on it by itself (routing experience; Frank, 2026-11-14).
 */

/** What a call reads besides the providers: tests hand these in, production reads the stores. */
export type WebSearchKindSources = {
  stored: () => KindStoredLists;
  providerOrder: () => readonly string[];
  ignored: () => ReadonlySet<string>;
};

export const PRODUCTION_SEARCH_SOURCES: WebSearchKindSources = {
  stored: () => readKindLists("web-search"),
  providerOrder: () => {
    try {
      // A search in a chat on a named pool tries that pool's providers first.
      return namedPoolProviderOrder("web-search") ?? readRoutingTable().providerOrder ?? [];
    } catch {
      // No routing store (embedded and test contexts): no operator order.
      return [];
    }
  },
  ignored: readOperatorIgnoredModelKeys,
};

/** The provider a search row runs on: its connection, or its own id when it needs none. */
function rowProvider(provider: Pick<PluginWebSearchProviderEntry, "id" | "connection">): string {
  return provider.connection ?? provider.id;
}

/** The model a search row runs, when its provider's catalogue file names one (Gemini grounding); ignoring it switches the row off. */
function rowModelKey(provider: Pick<PluginWebSearchProviderEntry, "connection">): string | undefined {
  if (!provider.connection) {
    return undefined;
  }
  const model = curatedDefaultFor(provider.connection, "web-search");
  return model ? modelKey(provider.connection, model) : undefined;
}

/**
 * The search providers as the resolver reads them. `providers` come in the
 * plugins' declared order (`sortWebSearchProvidersForAutoDetect`), which is the
 * default the resolver keeps within a tier.
 */
export function webSearchKindOrder(params: {
  providers: readonly PluginWebSearchProviderEntry[];
  config?: PlayerOneConfig;
  sources?: WebSearchKindSources;
  /** The credential store whose places keep a key out of web search. Absent: the agent's own, read when first asked. */
  authStore?: AuthProfileStore;
}): KindOrder {
  const sources = params.sources ?? PRODUCTION_SEARCH_SOURCES;
  const byKey = new Map(params.providers.map((provider) => [provider.id, provider] as const));
  const ignored = sources.ignored();
  const rows: KindRow[] = params.providers.map((provider) => ({
    key: provider.id,
    provider: rowProvider(provider),
    // By default the trial's own search, then the providers that need no key, come last, whatever the operator's order.
    tier: !provider.connection ? 2 : isPlayerOneTrialProvider(provider.connection) ? 1 : 0,
  }));
  return resolveKindOrder({
    kind: "web-search",
    rows,
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => {
        const provider = byKey.get(row.key);
        if (!provider?.connection) {
          return undefined;
        }
        const status = providerAccessStatus({ provider: provider.connection, cfg: params.config });
        // The seam's reason as a value (`not-connected`, `switched-off`, ...): a caller words it.
        return status.ok ? undefined : status.reason;
      },
      ignored: (row) => {
        const provider = byKey.get(row.key);
        const key = provider ? rowModelKey(provider) : undefined;
        return key !== undefined && ignored.has(key);
      },
      ...kindAccountFacts({ kind: "web-search", authStore: params.authStore }),
    },
  });
}
