import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  resolveKindOrder,
  type KindOrder,
  type KindRow,
  type KindStoredLists,
} from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import { VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { curatedKindModels, curatedProviderIds } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { liveVoiceOfferedOnly } from "./live-voice-kind.js";
import { defaultVoiceModelFor } from "./voice-models.js";

/**
 * Listening on calls (voice routing plan, section 02): the streaming transcribers a chained call listens with, on the
 * Transcription tab beside the list voice notes read. A row is `provider/model`, one of the call providers'
 * transcription rows that streams. Each provider's pick (the installation's, else the catalogue's live default) is its
 * row in the order; its other streaming models are offered below the line, so one row per provider is used by itself,
 * as the Live calls list's one row per provider was. xAI's rows start below the line too, as on Live calls, so no
 * installation's calls move to it by themselves.
 *
 * Read once, when a call starts (`resolveCallRoute`), for a call whose agent names no listening of its own; a reconnect
 * stays on its call's choices. Every step of a call passes its account's Live calls use (`kindAccountFacts` reads it
 * through the canon's `accountUseOf`). A call's own switches stay a call's: a provider turned off or never used for live
 * calls has its rows here off or never used too, and one always used has its pick row always used, unless the row has
 * a switch of its own here.
 */

export type CallListeningDeps = {
  cfg: PlayerOneConfig | undefined;
  /** The voice providers whose connection can serve a live call now. */
  connected: readonly string[];
  sources?: KindSources;
  authStore?: AuthProfileStore;
  /** A call's own switches, by provider. Absent: the Live calls store. */
  callSources?: KindSources;
};

/** The provider's rank in the catalogue: the default order a kind with no order of its own takes. */
export function catalogueRank(): (provider: string) => number {
  const catalogue = curatedProviderIds();
  return (provider) => {
    const at = catalogue.indexOf(provider);
    return at < 0 ? Number.MAX_SAFE_INTEGER : at;
  };
}

/** The row a provider's pick is on Listening on calls: `provider/<pick>`, or undefined when it has no streaming pick. */
export function callListeningPickKey(cfg: PlayerOneConfig | undefined, provider: string): string | undefined {
  const pick = defaultVoiceModelFor(cfg, "realtimeTranscription", provider);
  return pick ? `${provider}/${pick}` : undefined;
}

export function callListeningRows(cfg: PlayerOneConfig | undefined): KindRow[] {
  const rank = catalogueRank();
  return VOICE_CALL_PROVIDERS.toSorted((a, b) => rank(a) - rank(b)).flatMap((provider) => {
    const pick = defaultVoiceModelFor(cfg, "realtimeTranscription", provider);
    const streaming = curatedKindModels("transcription", provider).filter((row) => "realtime" in row && row.realtime);
    return streaming
      .toSorted((a, b) => Number(b.id === pick) - Number(a.id === pick))
      .map(
        (row): KindRow => ({
          key: `${provider}/${row.id}`,
          provider,
          tier: row.id === pick ? 0 : 1,
          ...(row.id !== pick || liveVoiceOfferedOnly(provider) ? { offeredOnly: true } : {}),
        }),
      );
  });
}

export function callListeningKindOrder(deps: CallListeningDeps): KindOrder {
  const sources = deps.sources ?? productionKindSources("call-listening");
  const connected = new Set(deps.connected);
  const rows = callListeningRows(deps.cfg);
  const stored = withCallSwitches(
    sources.stored(),
    (deps.callSources ?? productionKindSources("live-voice")).stored(),
    rows,
  );
  return resolveKindOrder({
    kind: "call-listening",
    rows,
    stored,
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => (connected.has(row.provider) ? undefined : "not-connected"),
      ...kindAccountFacts({ kind: "call-listening", authStore: deps.authStore }),
    },
  });
}

/**
 * Listening on calls' own switches with a call's laid under them: the Live calls store keys a switch by provider, so
 * off and never reach every row of the provider and always its pick row (tier 0), never its rows below the line.
 */
export function withCallSwitches(
  stored: KindStoredLists,
  calls: KindStoredLists,
  rows: readonly KindRow[],
): KindStoredLists {
  const own = new Set(
    [...stored.notRoutable, ...(stored.allowed ?? []), ...(stored.off ?? [])].map((key) => key.toLowerCase()),
  );
  const carried = (providers: readonly string[] | undefined, pickOnly = false) => {
    const named = new Set((providers ?? []).map((provider) => provider.toLowerCase()));
    return rows
      .filter((row) => named.has(row.provider) && !own.has(row.key.toLowerCase()) && (!pickOnly || row.tier === 0))
      .map((row) => row.key);
  };
  const off = [...(stored.off ?? []), ...carried(calls.off)];
  const allowed = [...(stored.allowed ?? []), ...carried(calls.allowed, true)];
  return {
    ...stored,
    notRoutable: [...stored.notRoutable, ...carried(calls.notRoutable)],
    ...(allowed.length > 0 ? { allowed } : {}),
    ...(off.length > 0 ? { off } : {}),
  };
}

/** The row a call listens on: the first that can serve, else the list's first, so the start fails with its reason. */
export type CallListeningChoice = { provider: string; model: string; allowed: boolean };

export function chooseCallListening(order: KindOrder): CallListeningChoice | undefined {
  const row = order.candidates[0] ?? order.routable[0]?.row;
  if (!row) {
    return undefined;
  }
  const model = row.key.slice(row.provider.length + 1);
  const allowed = order.routable.some((state) => state.row.key === row.key && state.decidedBy === "allowed");
  return { provider: row.provider, model, allowed };
}
