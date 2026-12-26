import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { modelKey } from "../agents/model-key.js";
import { getKnownProvider } from "../agents/providers/known-providers.js";
import { providerAccessStatus, type ProviderAccessReason } from "../agents/providers/provider-access.js";
import { resolveKindOrder, type KindDrop, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { kindAccountFacts, productionKindSources, type KindSources } from "../agents/routing/kind-sources.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SpeechProviderPlugin } from "../plugins/types.js";
import { defaultVoiceModelFor } from "../voice/voice-models.js";
import { listSpeechProviders, normalizeSpeechProviderId } from "./provider-registry.js";
import type { ResolvedTtsConfig } from "./tts.js";

/**
 * The one list spoken replies, narration and `audio_say` choose by (routable
 * model lists plan, phase 6). A row is a speech provider, by its id; the model
 * each speaks with stays on the row, as the Voice Models page keeps it
 * (`agents.defaults.voiceModels`, voice/voice-models.ts).
 *
 * The default order is the providers that speak on a connection, in the
 * operator's provider order, then the voice that needs no key (the free
 * Microsoft one), last. Which row serves is decided here and nowhere else:
 * `synthesizeSpeech` and `audio_say` walk the candidates, and `models.purposes`
 * draws the page from the same order.
 *
 * A row's account is asked for the place it holds for spoken replies
 * (`kindAccountFacts`): a key kept out of the kind is in the lower list, and
 * the voice that needs no key has no account to keep out.
 *
 * An agent with a voice of its own, and a provider a call names, are chosen on
 * purpose and never reach this order (tts.ts `planSpeech`, audio-say-tool.ts).
 */

/**
 * Speech providers whose row starts below the line, used only when picked or when an agent's own voice is on it,
 * until the operator moves it up: xAI's Grok speech, which joined spoken replies on 2026-11-16 for agents whose own
 * voice is xAI's, so no installation's replies move to it, or to its bill, by themselves.
 */
const OFFERED_ONLY_SPEECH_PROVIDERS: ReadonlySet<string> = new Set(["xai"]);

/** Why a row cannot serve, as a value; the seam's reasons plus the keyless voice being switched off in the speech settings. */
export type SpeechBlock = ProviderAccessReason;

export type SpeechKindDeps = {
  sources?: KindSources;
  /** The speech providers. Absent: the registered ones. */
  providers?: readonly SpeechProviderPlugin[];
  /** The provider's block, as a value. Absent: the provider access seam, and the speech settings for a voice with no connection. */
  blockOf?: (provider: SpeechProviderPlugin) => SpeechBlock | undefined;
  /** The credential store an account's place is read from. Absent: the agent's own. */
  authStore?: AuthProfileStore;
  /**
   * The turn the list is read for (T-1207): a row whose accounts are all refused for it by their own switch is passed
   * over with the seam's reason (`not-for-others`, `not-for-unattended`), so the next row speaks and the notice says why.
   * Its pool orders the providers and says which accounts are judged.
   */
  turnContext?: TurnContextInput;
};

/** The row key for a speech provider: its canonical id. */
export function speechRowKey(provider: Pick<SpeechProviderPlugin, "id">): string {
  return normalizeSpeechProviderId(provider.id) ?? provider.id;
}

/** The provider a speech row runs on: its connection, or its own id when it needs none. */
export function speechRowProvider(provider: Pick<SpeechProviderPlugin, "id" | "connection">): string {
  return provider.connection ?? speechRowKey(provider);
}

/** The model a speech row speaks with, as the ignore reads it: the provider's saved pick, else the catalogue's default. */
function speechModelKey(cfg: PlayerOneConfig, provider: SpeechProviderPlugin): string | undefined {
  if (!provider.connection) {
    return undefined;
  }
  const model = defaultVoiceModelFor(cfg, "speech", provider.connection);
  return model ? modelKey(provider.connection, model) : undefined;
}

export function speechKindOrder(
  params: { cfg: PlayerOneConfig; config: ResolvedTtsConfig } & SpeechKindDeps,
): KindOrder {
  const { cfg, config } = params;
  const sources = params.sources ?? productionKindSources("spoken-replies", { turnContext: params.turnContext });
  const providers = params.providers ?? listSpeechProviders(cfg);
  const byKey = new Map(providers.map((provider) => [speechRowKey(provider), provider] as const));
  const ignored = sources.ignored();
  const blockOf =
    params.blockOf ??
    ((provider: SpeechProviderPlugin): SpeechBlock | undefined => {
      if (provider.connection) {
        const status = providerAccessStatus({
          provider: provider.connection,
          cfg,
          ...(params.turnContext ? { turnContext: params.turnContext } : {}),
        });
        return status.ok ? undefined : status.reason;
      }
      // A voice that needs no key is set up, or switched off in the speech settings.
      return (provider.isConfigured?.({ cfg, config }) ?? true) ? undefined : "switched-off";
    });
  const rows: KindRow[] = providers.map((provider) => ({
    key: speechRowKey(provider),
    provider: speechRowProvider(provider),
    // The voice that needs no key comes last by default, whatever the operator's provider order says.
    tier: provider.connection ? 0 : 1,
    ...(OFFERED_ONLY_SPEECH_PROVIDERS.has(speechRowKey(provider)) ? { offeredOnly: true } : {}),
  }));
  return resolveKindOrder({
    kind: "spoken-replies",
    rows,
    stored: sources.stored(),
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => {
        const provider = byKey.get(row.key);
        return provider ? blockOf(provider) : undefined;
      },
      ignored: (row) => {
        const provider = byKey.get(row.key);
        const key = provider ? speechModelKey(cfg, provider) : undefined;
        return key !== undefined && ignored.has(key);
      },
      ...kindAccountFacts({
        kind: "spoken-replies",
        authStore: params.authStore,
        turnContext: params.turnContext,
      }),
    },
  });
}

/** The providers a call tries, first to last, for a request that names none and whose agent has no voice of its own. */
export function speechCandidates(order: KindOrder, providers: readonly SpeechProviderPlugin[]): SpeechProviderPlugin[] {
  const byKey = new Map(providers.map((provider) => [speechRowKey(provider), provider] as const));
  return order.candidates.flatMap((row) => (byKey.has(row.key) ? [byKey.get(row.key) as SpeechProviderPlugin] : []));
}

/** A provider's name as the page and the notices call it. */
export function speechProviderName(provider: Pick<SpeechProviderPlugin, "id" | "label" | "connection">): string {
  // The name the Accounts page gives the connection, else the speech provider's own label.
  return (provider.connection ? getKnownProvider(provider.connection)?.displayName : undefined) ?? provider.label;
}

const BLOCK_WORDS: Readonly<Record<ProviderAccessReason, string>> = {
  "not-connected": "not connected",
  "switched-off": "switched off",
  unavailable: "no account that can serve right now",
  "needs-api-key": "connected by a sign-in, and speech needs an API key",
  "kept-out": "its account is not used automatically for spoken replies",
  "not-for-others": "its account is not used for other people's work",
  "not-for-unattended": "its account is not used for unattended work",
  "only-when-picked": "its account for spoken replies can't serve, and the others are used only when picked",
  "not-in-pool": "not in this chat's account pool",
};

/** Why a row was passed over, in the few words a notice carries. */
export function speechDropWords(drop: KindDrop): string {
  switch (drop.drop) {
    case "provider_unavailable":
      return BLOCK_WORDS[drop.detail as ProviderAccessReason] ?? drop.detail;
    case "model_ignored":
      return "its model is ignored";
    case "model_off":
      return "it is turned off for spoken replies";
    case "account_not_routable":
      return "its account is not routable";
    case "model_not_routable":
      return "it is in the not routable list";
  }
}

/** A speech provider that failed when it was tried, and why, in a few words. */
export type SpeechAttemptFailure = {
  provider: string;
  why: string;
  /** What to tell an operator who asks, when it is a sentence of ours (the connection's), never a provider's own message. */
  detail?: string;
};

/**
 * The sentence an answer carries when it was spoken on a later row than the
 * list's first, so nothing is spoken on another provider without saying so:
 * every row ahead of the one that spoke, with why it did not (except a
 * provider that was never connected for speech and never placed). The operator changes
 * the order on the Voice Models page.
 */
export function speechFallbackNotice(params: {
  order: KindOrder;
  providers: readonly SpeechProviderPlugin[];
  /** The row that spoke. */
  used: string;
  /** Providers that were tried ahead of it and failed, with what they said. */
  failed: readonly SpeechAttemptFailure[];
}): string | undefined {
  const { order, used } = params;
  const labelOf = (key: string) => {
    const provider = params.providers.find((candidate) => speechRowKey(candidate) === key);
    return provider ? speechProviderName(provider) : key;
  };
  const ahead: string[] = [];
  for (const state of order.routable) {
    if (state.row.key === used) {
      break;
    }
    // A provider nobody connected for speech (not connected at all, or only by a sign-in, which serves no speech),
    // and nobody placed, is not one the list passed over: it was never in use, and an instance with one voice provider
    // would otherwise say so under every reply. A placed row is the operator's.
    if (
      !state.placed &&
      state.kept?.drop === "provider_unavailable" &&
      (state.kept.detail === "not-connected" || state.kept.detail === "needs-api-key")
    ) {
      continue;
    }
    const failure = params.failed.find((entry) => entry.provider === state.row.key);
    const why = failure?.why ?? (state.kept ? speechDropWords(state.kept) : undefined);
    if (why) {
      ahead.push(`${labelOf(state.row.key)} (${why})`);
    }
  }
  if (ahead.length === 0) {
    return undefined;
  }
  return `Spoken on ${labelOf(used)}, not on ${ahead.join(", ")}: the next provider in the Spoken replies list (Voice > Services) answered.`;
}
