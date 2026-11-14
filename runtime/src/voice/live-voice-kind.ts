import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { curatedProviderIds } from "../catalog/curated-models.js";

/**
 * Live voice's two lists (routable model lists plan, phase 7). A row is a voice
 * provider, by its id. The order chooses the provider of a call for an agent
 * with no voice of its own: the first row whose connection can serve a live
 * call. It is read once, in the runtime, before the call starts
 * (`voice.session.start`), so the providers of a call are fixed when it
 * starts: nothing here is read again during a call, and nothing switches
 * provider mid-call. An agent with a voice of its own is never moved: its
 * provider is a choice on purpose, and it works from either list.
 *
 * The voice-bot and the call path's wire format are untouched: the runtime
 * chooses, then starts the call with that provider as it always started one.
 */

export type LiveVoiceDeps = {
  sources?: KindSources;
  /** The voice providers whose connection can serve a live call now. */
  connected: readonly string[];
};

export function liveVoiceKindOrder(deps: LiveVoiceDeps): KindOrder {
  const sources = deps.sources ?? productionKindSources("live-voice");
  // The default order is the operator's provider order, then the catalogue's (the one a kind with no order of its own takes).
  const catalogue = curatedProviderIds();
  const rank = (provider: string) => {
    const at = catalogue.indexOf(provider);
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
  const rows: KindRow[] = VOICE_CALL_PROVIDERS.toSorted((a, b) => rank(a) - rank(b)).map((provider) => ({
    key: provider,
    provider,
    tier: 0,
  }));
  const connected = new Set(deps.connected);
  return resolveKindOrder({
    kind: "live-voice",
    rows,
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
    },
  });
}

/**
 * The provider a call for an agent with no voice of its own starts on: the
 * first row that can serve, else the first row of the list, so a start that
 * cannot be served fails with that provider's own reason (the connection's
 * sentence, naming the Providers page), as a start always did.
 */
export function chooseLiveVoiceProvider(order: KindOrder): string | undefined {
  return (order.candidates[0] ?? order.routable[0]?.row)?.provider;
}
