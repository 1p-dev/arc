import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import {
  isTurnedOffForKind,
  kindAccountReason,
  productionKindSources,
  type KindSources,
} from "../agents/routing/kind-sources.js";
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
 *
 * A provider whose every key the operator kept out of live calls is in the
 * lower list (`kindAccountReason`, the account's stored place), so a call never
 * starts on it by itself (routing experience; Frank, 2026-11-14). One the
 * operator turned off for live calls is in neither list, and no new call starts
 * on it, the agent's own voice included ({@link liveVoiceTurnedOff}).
 */

/**
 * The call providers the list offers below the line until the operator moves
 * one up or allows it: xAI, a call voice since 4.0.34 (Frank, 2026-11-16), so
 * no installation's calls move to it by themselves, whatever the provider
 * order says. An agent whose own voice is on it calls on it from either list.
 */
const OFFERED_ONLY_CALL_PROVIDERS: ReadonlySet<string> = new Set(["xai"]);

/** True for a call provider no call starts on by itself until the operator moves its row up. */
export function liveVoiceOfferedOnly(provider: string): boolean {
  return OFFERED_ONLY_CALL_PROVIDERS.has(provider);
}

export type LiveVoiceDeps = {
  sources?: KindSources;
  /** The voice providers whose connection can serve a live call now. */
  connected: readonly string[];
  /** The credential store whose places keep a key out of live calls. Absent: the agent's own, read when first asked. */
  authStore?: AuthProfileStore;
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
    ...(liveVoiceOfferedOnly(provider) ? { offeredOnly: true } : {}),
  }));
  const connected = new Set(deps.connected);
  return resolveKindOrder({
    kind: "live-voice",
    rows,
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
      accountReason: kindAccountReason({ kind: "live-voice", authStore: deps.authStore }),
    },
  });
}

/**
 * The provider a call for an agent with no voice of its own starts on: the
 * first row that can serve, else the first row of the list, so a start that
 * cannot be served fails with that provider's own reason (the connection's
 * sentence, naming the Accounts page), as a start always did.
 */
export function chooseLiveVoiceProvider(order: KindOrder): string | undefined {
  return (order.candidates[0] ?? order.routable[0]?.row)?.provider;
}

/** The operator turned `provider` off for live calls: no new call starts on it, whoever chose it. */
export function liveVoiceTurnedOff(provider: string, sources?: KindSources): boolean {
  return isTurnedOffForKind("live-voice", provider, sources);
}

/**
 * Whether the operator allowed `provider`'s row of the list: it is used by
 * itself whatever its account's place, so the call's account is chosen on
 * purpose (a key kept out of live calls may serve it).
 */
export function liveVoiceRowAllowed(order: KindOrder, provider: string): boolean {
  return order.routable.some((state) => state.row.provider === provider && state.decidedBy === "allowed");
}
