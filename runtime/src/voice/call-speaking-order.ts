import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { catalogueRank } from "./call-listening-kind.js";
import { liveVoiceOfferedOnly } from "./live-voice-kind.js";

/**
 * What a chained call speaks with for an agent with no voice of its own (voice routing plan, section 02): the Speech
 * list, on the rows that can serve a call. The call has no list of its own: it takes the order the operator gave
 * Speech, so a reply and a call from the same agent speak on the same provider, and the call providers only, since the
 * free Microsoft voice speaks replies alone.
 *
 * A call's own switches stay a call's: a provider turned off, blocked or allowed for live calls is so here, whatever its
 * Speech row says for spoken replies, and every step of a call passes its account's Live calls use. A provider no call
 * starts on by itself (xAI) starts below the line, as it did on Live calls.
 *
 * Read once, when a call starts (`inferVoiceProvider`), so nothing switches during a call.
 */

export type CallSpeakingDeps = {
  /** The voice providers whose connection can serve a live call now. */
  connected: readonly string[];
  /** Speech's order. Absent: the Speech store. */
  speechSources?: KindSources;
  /** A call's own switches. Absent: the Live calls store. */
  callSources?: KindSources;
  authStore?: AuthProfileStore;
};

export function callSpeakingRows(): KindRow[] {
  const rank = catalogueRank();
  return VOICE_CALL_PROVIDERS.toSorted((a, b) => rank(a) - rank(b)).map((provider) => ({
    key: provider,
    provider,
    tier: 0,
    ...(liveVoiceOfferedOnly(provider) ? { offeredOnly: true } : {}),
  }));
}

export function callSpeakingKindOrder(deps: CallSpeakingDeps): KindOrder {
  const speech = deps.speechSources ?? productionKindSources("spoken-replies");
  const calls = deps.callSources ?? productionKindSources("live-voice");
  const order = speech.stored();
  const switches = calls.stored();
  const connected = new Set(deps.connected);
  return resolveKindOrder({
    kind: "live-voice",
    rows: callSpeakingRows(),
    stored: {
      routable: order.routable,
      notRoutable: switches.notRoutable,
      ...(switches.allowed ? { allowed: switches.allowed } : {}),
      ...(switches.off ? { off: switches.off } : {}),
      ...(switches.offFrom ? { offFrom: switches.offFrom } : {}),
    },
    facts: {
      providerOrder: speech.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
      ...kindAccountFacts({ kind: "live-voice", authStore: deps.authStore }),
    },
  });
}
