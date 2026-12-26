import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import {
  FAST_VOICE_PROVIDER,
  NO_VOICE_BOT_CAPABILITIES,
  realtimeCallProviders,
  type VoiceBotSupports,
} from "../canon/voice-speech-models.js";
import { curatedKindModels } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultVoiceModelFor } from "./voice-models.js";

/**
 * Realtime (voice routing plan, section 02): the speech-to-speech models a realtime call runs on, on the Calls tab. A
 * row is `provider/model`, one of the realtime voice rows of a provider the connected voice service runs realtime on
 * (`realtimeCallProviders`: OpenAI's, and xAI's on a voice-bot that announces `realtime-xai-v1`). The provider's pick
 * (the installation's realtime pick, else the catalogue's default) is its row in the order; its other realtime models
 * are offered below the line. Another provider's rows all start under "Only when you pick it", as xAI's Speech row does: the
 * operator moves one up or allows it, or an agent whose Realtime with names that provider, or whose own voice is on it,
 * brings its pick up for its own calls (`ownProvider`).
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
  /** The turn the call is, when the caller is not in its scope: its pool's accounts are the ones judged. */
  turnContext?: TurnContextInput;
  /** What the connected voice-bot announced: which providers' realtime rows it can run. Absent, OpenAI's alone. */
  supports?: VoiceBotSupports;
  /**
   * The provider the calling agent's Realtime with names, else its own voice's: its pick joins the order for that
   * agent's calls even while it is offered below the line, under the same account and consent rules. Absent for the
   * list as the Calls tab draws it.
   */
  ownProvider?: string;
};

export function realtimeRows(
  cfg: PlayerOneConfig | undefined,
  supports: VoiceBotSupports = NO_VOICE_BOT_CAPABILITIES,
  ownProvider?: string,
): KindRow[] {
  return realtimeCallProviders(supports).flatMap((provider) => {
    // OpenAI's pick, and the one the calling agent names (its Realtime with, else its own voice's), are used by
    // themselves. Every other provider's rows start below the line, so no call moves to a provider by itself when the
    // voice-bot starts running it.
    const leads = provider === FAST_VOICE_PROVIDER || provider === ownProvider;
    const pick = leads ? defaultVoiceModelFor(cfg, "realtimeVoice", provider) : undefined;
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
  const sources = deps.sources ?? productionKindSources("realtime", { turnContext: deps.turnContext });
  const connected = new Set(deps.connected);
  return resolveKindOrder({
    kind: "realtime",
    rows: realtimeRows(deps.cfg, deps.supports, deps.ownProvider),
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
      ...kindAccountFacts({ kind: "realtime", authStore: deps.authStore, turnContext: deps.turnContext }),
    },
  });
}
