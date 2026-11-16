import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import { FAST_VOICE_PROVIDER } from "../canon/voice-speech-models.js";
import { curatedKindModels } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultVoiceModelFor } from "./voice-models.js";

/**
 * Realtime (voice routing plan, section 02): the speech-to-speech models a realtime call runs on, on the Calls tab. A
 * row is `provider/model`, one of the realtime voice rows of a provider the voice service runs realtime on (OpenAI's
 * alone today, `FAST_VOICE_PROVIDER`). The provider's pick (the installation's Fast voice pick, else the catalogue's
 * default) is its row in the order; its other realtime models are offered below the line.
 *
 * Read once, when a realtime call starts (an agent's call mode, else the installation's), fixed for the call.
 * The call mode is the operator's choice, so a realtime call runs on its row's account as named, as Fast voice did.
 */

export type RealtimeDeps = {
  cfg: PlayerOneConfig | undefined;
  /** The voice providers whose connection can serve a live call now. */
  connected: readonly string[];
  sources?: KindSources;
  authStore?: AuthProfileStore;
};

/** The voice providers a realtime call can run on: the voice service builds OpenAI's alone. */
export const REALTIME_CALL_PROVIDERS: readonly string[] = [FAST_VOICE_PROVIDER];

export function realtimeRows(cfg: PlayerOneConfig | undefined): KindRow[] {
  return REALTIME_CALL_PROVIDERS.flatMap((provider) => {
    const pick = defaultVoiceModelFor(cfg, "realtimeVoice", provider);
    return curatedKindModels("realtime", provider)
      .toSorted((a, b) => Number(b.id === pick) - Number(a.id === pick))
      .map(
        (row): KindRow => ({
          key: `${provider}/${row.id}`,
          provider,
          tier: row.id === pick ? 0 : 1,
          ...(row.id === pick ? {} : { offeredOnly: true }),
        }),
      );
  });
}

export function realtimeKindOrder(deps: RealtimeDeps): KindOrder {
  const sources = deps.sources ?? productionKindSources("realtime");
  const connected = new Set(deps.connected);
  return resolveKindOrder({
    kind: "realtime",
    rows: realtimeRows(deps.cfg),
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
      ...kindAccountFacts({ kind: "realtime", authStore: deps.authStore }),
    },
  });
}
