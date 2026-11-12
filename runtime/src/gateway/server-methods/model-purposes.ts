import { accountKindForCredential } from "../../agents/account-plan-predicate.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { hasStaticProviderAuth } from "../../agents/model-auth.js";
import { accountKindServed } from "../../agents/model-billing.js";
import { providerAccessStatus } from "../../agents/providers/provider-access.js";
import { getProvider } from "../../agents/providers/store.js";
import { resolveProviderWebSearchPluginConfig } from "../../agents/tools/web-search-provider-config.js";
import { accountKindOf, type AccountKind } from "../../canon/account-kind.js";
import { resolvePlayerOneStateDir } from "../../canon/paths.js";
import { PLAYER_ONE_VOICE_DISPLAY_NAME, isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import { speaksOnLiveCalls, VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import { type ModelKind, type SpeechRow, type VoiceDetail, kindOfPurpose } from "../../catalog/catalogue-format.js";
import {
  curatedCanonicalModelId,
  curatedCatalogueRevision,
  curatedDefaultFor,
  curatedDispatchModelId,
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
  curatedProviderIds,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "../../catalog/curated-models.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import { resolveAgentModelPrimaryValue } from "../../config/model-input.js";
import type { VoiceModelsConfig } from "../../config/types.agent-defaults.js";
import {
  decisionsEndpointFor,
  judgementDefaultFor,
  judgementOfferedModelIds,
} from "../../judge/judgement-providers.js";
import { judgementAdapterProviders } from "../../judge/service.js";
import { defaultAudioModelFor, defaultImageModelFor } from "../../media-understanding/defaults.js";
import { buildMediaUnderstandingRegistry } from "../../media-understanding/provider-registry.js";
import { listManagedInfrastructureProviders } from "../../media-understanding/recording-transcriber.js";
import { resolveModelEntries } from "../../media-understanding/resolve.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import { embeddingCatalogueProvider, MEMORY_REMOTE_EMBEDDING_PROVIDERS } from "../../memory/embedding-catalogue.js";
import { listVoiceCredentials } from "../../voice/credentials.js";
import { listWebSearchProviders, resolveWebSearchProviderId } from "../../web-search/runtime.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * `models.purposes`: for each job a model does besides chatting, the providers
 * this runtime can do it with, their rows, the model catalogue's default,
 * whether this installation can use each provider for it (and why not), and
 * the model the instance's setting names, as the runtime will resolve it. The
 * admin model pages (Image Models, Agent Models' Web Search, Embedding Models,
 * Voice, Decision Models) list from it, so the UI names no model and
 * re-implements no rule: what counts as a row, which row is the default, and
 * what a saved id that the provider has dropped turns into are all answered
 * here, by the readers the runtime itself uses.
 *
 * The purposes are the catalogue's own names (`defaultFor` values and kind
 * purposes), plus `judgement`, the catalogue's role id for decision models
 * (British spelling by operator ruling). Everything is read when asked, from
 * the catalogue in hand and the live config.
 */

/** The purposes `models.purposes` answers, named as the catalogue names them. */
export const MODEL_PURPOSES = [
  "image-description",
  "web-search",
  "audio-description",
  "transcription",
  "realtime-transcription",
  "speech",
  "narration",
  "realtime-voice",
  "embedding",
  "judgement",
] as const;
export type ModelPurpose = (typeof MODEL_PURPOSES)[number];

/** One model a list can offer. Kind facts appear only on rows of that kind. */
export type PurposeRow = {
  id: string;
  name: string;
  tagline?: string;
  description?: string;
  releasedAt?: string;
  /** Transcription: true when it streams (a live call can use it). */
  realtime?: boolean;
  /** Speech and realtime: the fixed voices it takes. */
  voices?: string[];
  /** Speech and realtime: what the provider states about some of those voices, by voice id. */
  voiceDetails?: Record<string, VoiceDetail>;
  /** Speech: it takes speaking instructions. */
  instructions?: true;
  /**
   * Spoken replies: false when a live call cannot speak with it (its
   * provider's live-call socket does not serve it), so calls speak with the
   * provider's default instead. Absent: calls can, or it is not known.
   */
  liveCalls?: false;
  /** Embedding: what it embeds. */
  input?: string[];
  /** Embedding: the vector length it returns by default. */
  dimensions?: number;
  /** Embedding: the lengths it can be asked for. */
  dimensionOptions?: number[];
};

/** Why a provider cannot be picked for a purpose. */
export type PurposeUnusableReason =
  /** No account for the provider at all. */
  | "not-connected"
  /** The provider is connected, but this use reads a key of its own (a voice key, until voice runs on the connection). */
  | "no-key"
  /** The operator switched the provider, or every account it has, off on the Providers page, and this use honours that. */
  | "switched-off"
  /** Connected, but none of its accounts can serve right now (cooling down or failed). */
  | "unavailable"
  /** Connected only by a sign-in, and this use needs an API key on the same provider (the provider access seam's answer). */
  | "needs-api-key";

/**
 * The instance's saved choice for a purpose on one provider, as the runtime
 * will read it: `current` when it names a current row, `replaced` when the
 * catalogue moved it to its successor, `not-offered` when the provider no
 * longer offers it for this purpose.
 */
export type PurposeCurrent = {
  saved: string;
  /** The row the runtime uses for it, when that is one of this purpose's rows. */
  row?: string;
  status: "current" | "replaced" | "not-offered";
};

export type PurposeProvider = {
  /** The catalogue provider id (for a web-search provider that runs no model, its plugin id). */
  provider: string;
  /** The id the setting uses for this provider, when it differs (memory calls Google `gemini`, web search calls xAI `grok`). */
  settingId?: string;
  /** A display name, for a provider the catalogue has no file for (a web-search provider that runs no model), or Player One Provider's. */
  label?: string;
  rows: PurposeRow[];
  /** The catalogue's default row for this purpose on this provider. */
  default?: string;
  usable: boolean;
  reason?: PurposeUnusableReason;
  current?: PurposeCurrent;
  /**
   * The kind of account this use runs on here: "api", "subscription" or
   * "included" (canon/account-kind.ts), the word the list shows beside the
   * provider. A use that reads a key of its own (a live call's voice key, a
   * web-search key) runs on that key, an API key; any other on the provider's
   * own accounts. Absent for a provider the catalogue has no file for.
   */
  accountKind?: AccountKind;
};

export type PurposeAnswer = {
  providers: PurposeProvider[];
  /** The setting holds something this list cannot show as one pick (a hand-made list, a local model). */
  custom?: true;
  /** Web search: the search provider the config names (its `settingId` or `provider`), when it names one listed here. */
  configured?: string;
  /** Web search: the search provider in effect (its `settingId` or `provider`), configured or auto-detected. */
  active?: string;
};

export type ModelPurposesPayload = {
  revision: number;
  purposes: Record<ModelPurpose, PurposeAnswer>;
};

/** What the answer reads besides the catalogue; tests replace these. */
export type ModelPurposesDeps = {
  cfg: PlayerOneConfig;
  hasProviderAuth: (provider: string) => boolean;
  isSwitchedOff: (provider: string) => boolean;
  voiceKeyProviders: () => ReadonlySet<string>;
  mediaProviders: () => MediaUnderstandingProvider[];
  /** Providers holding a key the platform supplies: Player One Provider, when this instance has it. */
  platformProviders: () => readonly string[];
  voiceProviders: () => readonly string[];
  memoryEmbeddingProviders: () => readonly string[];
  /**
   * Whether a provider's connection can serve a part other than chat, by the
   * provider access seam (agents/providers/provider-access.ts), which reads
   * the connection and nothing else: embeddings and decision models are
   * reached through it, so their pages answer as it does.
   */
  connectionAccess: (provider: string) => { usable: true } | { usable: false; reason: PurposeUnusableReason };
  judgementProviders: () => string[];
  /** The provider's account kind from its stored accounts (agents/model-billing.ts). Absent: none is known. */
  accountKind?: (provider: string) => AccountKind | undefined;
  webSearchProviders: (cfg: PlayerOneConfig) => ReturnType<typeof listWebSearchProviders>;
  activeWebSearchProvider: (cfg: PlayerOneConfig) => string | undefined;
};

function productionDeps(): ModelPurposesDeps {
  const cfg = loadConfig();
  const agentDir = resolvePlayerOneCodingAgentDir();
  return {
    cfg,
    hasProviderAuth: (provider) => {
      try {
        return hasStaticProviderAuth({ provider, cfg, agentDir });
      } catch {
        return false;
      }
    },
    isSwitchedOff: (provider) => {
      try {
        return getProvider(provider)?.enabled === false;
      } catch {
        // No providers store (embedded and test contexts): no operator override.
        return false;
      }
    },
    voiceKeyProviders: () => {
      try {
        return new Set(listVoiceCredentials(resolvePlayerOneStateDir()).map((credential) => credential.provider));
      } catch {
        return new Set();
      }
    },
    mediaProviders: () => [...buildMediaUnderstandingRegistry().values()],
    platformProviders: listManagedInfrastructureProviders,
    voiceProviders: () => VOICE_CALL_PROVIDERS,
    memoryEmbeddingProviders: () => MEMORY_REMOTE_EMBEDDING_PROVIDERS,
    connectionAccess: (provider) => {
      const status = providerAccessStatus({ provider, cfg, agentDir });
      return status.ok ? { usable: true } : { usable: false, reason: status.reason };
    },
    judgementProviders: judgementAdapterProviders,
    accountKind: (provider) => {
      try {
        return accountKindServed(provider);
      } catch {
        return undefined;
      }
    },
    webSearchProviders: (config) => listWebSearchProviders({ config }),
    // "Auto" is decided live, on the connections as they are now (web-search/runtime.ts).
    activeWebSearchProvider: (config) => {
      try {
        return resolveWebSearchProviderId({ config, search: config.tools?.web?.search }) || undefined;
      } catch {
        return undefined;
      }
    },
  };
}

function chatRow(row: ReturnType<typeof curatedRowsForProvider>[number]): PurposeRow {
  return {
    id: row.id,
    name: row.name,
    ...(row.tagline ? { tagline: row.tagline } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.releasedAt ? { releasedAt: row.releasedAt } : {}),
  };
}

function kindRow(kind: ModelKind, row: ReturnType<typeof curatedKindModels>[number]): PurposeRow {
  const base: PurposeRow = {
    id: row.id,
    name: row.name,
    ...(row.tagline ? { tagline: row.tagline } : {}),
    ...(row.description ? { description: row.description } : {}),
    ...(row.releasedAt ? { releasedAt: row.releasedAt } : {}),
  };
  if (kind === "transcription" && "realtime" in row) {
    return { ...base, realtime: row.realtime };
  }
  if ((kind === "speech" || kind === "realtime") && "voices" in row) {
    const withVoices: PurposeRow = {
      ...base,
      ...(row.voices ? { voices: [...row.voices] } : {}),
      // Only where the catalogue states facts about a voice: the Voice page shows them, nothing where absent.
      ...(row.voiceDetails ? { voiceDetails: structuredClone(row.voiceDetails) } : {}),
    };
    return "instructions" in row && row.instructions ? { ...withVoices, instructions: true } : withVoices;
  }
  if (kind === "embedding" && "dimensions" in row) {
    return {
      ...base,
      input: [...row.input],
      dimensions: row.dimensions,
      ...(row.dimensionOptions ? { dimensionOptions: [...row.dimensionOptions] } : {}),
    };
  }
  return base;
}

/** The purposes a live call and audio_say run on the voice providers. */
type VoicePurpose = "speech" | "narration" | "realtime-transcription" | "realtime-voice";

/** The `agents.defaults.voiceModels` key each voice purpose's pick is saved under. */
const VOICE_MODELS_KEY = {
  speech: "speech",
  narration: "narration",
  "realtime-transcription": "realtimeTranscription",
  "realtime-voice": "realtimeVoice",
} as const satisfies Record<VoicePurpose, keyof VoiceModelsConfig>;

/** A purpose's rows on one provider. */
function rowsFor(purpose: ModelPurpose, provider: string): PurposeRow[] {
  if (purpose === "judgement") {
    // A decisions endpoint's models are its own: the catalogue has no rows for them.
    const endpoint = decisionsEndpointFor(provider);
    if (endpoint) {
      return endpoint.models.map((id) => ({ id, name: id }));
    }
    // The native rows, and the opt-in ones the operator may choose though the judge never takes them by default.
    const ids = new Set(judgementOfferedModelIds(provider));
    return curatedRowsForProvider(provider)
      .filter((row) => ids.has(row.id))
      .map(chatRow);
  }
  const kind = kindOfPurpose(purpose);
  if (kind) {
    const rows = curatedKindModels(kind, provider);
    // A live call streams, so only a streaming row can listen on one.
    const usable =
      purpose === "realtime-transcription" ? rows.filter((row) => "realtime" in row && row.realtime) : rows;
    // Spoken replies are a live call's too: a row the call's socket does not
    // serve is still offered (audio_say and channel replies use it) and marked.
    return usable.map((row) =>
      purpose === "speech" && kind === "speech" && !speaksOnLiveCalls(provider, row as SpeechRow)
        ? { ...kindRow(kind, row), liveCalls: false as const }
        : kindRow(kind, row),
    );
  }
  if (purpose === "image-description") {
    // Any dispatchable chat row that takes images can describe one.
    return curatedRowsForProvider(provider)
      .filter((row) => row.api && row.input.includes("image") && !isCuratedChatUnsupported(provider, row.id))
      .map(chatRow);
  }
  // Web search and audio description: the catalogue vouches only for the row
  // it marks, since no row field says which others can do the job.
  const marked = curatedDefaultFor(provider, purpose as "web-search" | "audio-description");
  return curatedRowsForProvider(provider)
    .filter((row) => row.id === marked)
    .map(chatRow);
}

/** A purpose's default on one provider: the row the runtime takes when nothing is set. */
function defaultFor(purpose: ModelPurpose, provider: string): string | undefined {
  if (purpose === "image-description") {
    return defaultImageModelFor(provider);
  }
  if (purpose === "judgement") {
    // The chain's leading model on this provider; an opt-in-only provider has none.
    return judgementDefaultFor(provider);
  }
  return curatedDefaultFor(provider, purpose);
}

/** How the runtime reads a saved id on `provider` for `purpose`, against the purpose's rows. */
function currentFor(purpose: ModelPurpose, provider: string, rows: PurposeRow[], saved: string): PurposeCurrent {
  const kind = kindOfPurpose(purpose);
  const canonical = kind
    ? (curatedKindModel(kind, provider, saved)?.id ?? saved)
    : curatedCanonicalModelId(provider, saved);
  const sent = kind ? curatedKindDispatchId(kind, provider, saved) : curatedDispatchModelId(provider, saved);
  const ids = new Set(rows.map((row) => row.id));
  if (ids.has(canonical)) {
    return { saved, row: canonical, status: "current" };
  }
  if (ids.has(sent)) {
    return { saved, row: sent, status: "replaced" };
  }
  return { saved, status: "not-offered" };
}

function splitRef(ref: string | undefined): { provider: string; id: string } | undefined {
  const value = ref?.trim() ?? "";
  const slash = value.indexOf("/");
  return slash > 0 && slash < value.length - 1
    ? { provider: value.slice(0, slash), id: value.slice(slash + 1) }
    : undefined;
}

function entry(
  purpose: ModelPurpose,
  provider: string,
  usable: { usable: boolean; reason?: PurposeUnusableReason },
  extra?: Partial<PurposeProvider>,
): PurposeProvider {
  const rows = rowsFor(purpose, provider);
  const fallback = defaultFor(purpose, provider);
  return {
    provider,
    rows,
    ...(fallback ? { default: fallback } : {}),
    usable: usable.usable,
    ...(usable.reason ? { reason: usable.reason } : {}),
    ...extra,
  };
}

function kindField(kind: AccountKind | undefined): { accountKind?: AccountKind } {
  return kind ? { accountKind: kind } : {};
}

/** The catalogue's provider order, then anything the catalogue has no file for. */
function inCatalogueOrder(providers: Iterable<string>): string[] {
  const wanted = new Set(providers);
  const order = curatedProviderIds().filter((id) => wanted.has(id));
  return [...order, ...[...wanted].filter((id) => !order.includes(id)).toSorted()];
}

function withCurrent(purpose: ModelPurpose, provider: PurposeProvider, saved: string | undefined): PurposeProvider {
  return saved ? { ...provider, current: currentFor(purpose, provider.provider, provider.rows, saved) } : provider;
}

/** A key a use reads of its own (a voice key, a web-search key): an API key, whatever the provider's chat accounts are. */
const OWN_KEY = { type: "api_key" } as const;

export function modelPurposesPayload(deps: ModelPurposesDeps = productionDeps()): ModelPurposesPayload {
  const { cfg } = deps;
  // The kind each list shows beside a provider: its own accounts' for a use
  // that runs on them, an API key's for one that reads a key of its own.
  const accountsKind = (provider: string) => kindField(deps.accountKind?.(provider));
  const ownKeyKind = (provider: string) => kindField(accountKindForCredential(provider, OWN_KEY));
  const accountFor = (provider: string) =>
    deps.hasProviderAuth(provider) ? { usable: true } : { usable: false, reason: "not-connected" as const };
  const media = deps.mediaProviders();
  const mediaRegistry = new Map(media.map((provider) => [provider.id, provider] as const));
  const mediaWith = (can: (provider: MediaUnderstandingProvider) => boolean) =>
    inCatalogueOrder(media.filter(can).map((provider) => provider.id));

  // Image description: the model inbound images and the image tool describe with.
  const imageModel = splitRef(resolveAgentModelPrimaryValue(cfg.agents?.defaults?.imageModel));
  const imageEntries = resolveModelEntries({
    cfg,
    capability: "image",
    config: cfg.tools?.media?.image,
    providerRegistry: mediaRegistry,
  });
  const imageDescription: PurposeAnswer = {
    providers: mediaWith((provider) => typeof provider.describeImage === "function")
      .map((provider) => entry("image-description", provider, accountFor(provider), accountsKind(provider)))
      .filter((provider) => provider.rows.length > 0)
      .map((provider) =>
        withCurrent(
          "image-description",
          provider,
          imageModel?.provider === provider.provider ? imageModel.id : undefined,
        ),
      ),
    // A hand-made tools.media.image list decides inbound images before the setting does.
    ...(imageEntries.length > 0 ? { custom: true as const } : {}),
  };

  // Transcription of files, by a transcription row or (Google) a chat row marked for audio.
  const audioEntries = resolveModelEntries({
    cfg,
    capability: "audio",
    config: cfg.tools?.media?.audio,
    providerRegistry: mediaRegistry,
  });
  const single = audioEntries.length === 1 && audioEntries[0]?.type !== "cli" ? audioEntries[0] : undefined;
  const audioProvider = single?.provider?.trim();
  const audioSaved = audioProvider ? single?.model?.trim() || defaultAudioModelFor(audioProvider) : undefined;
  // Player One Provider (canon/player-one-voice.ts), the provider holding the key the
  // platform supplies, is listed FIRST, as "Player One Provider" with its "Included"
  // label, and is the one in effect while the operator has chosen no provider:
  // it is what a recording then goes to (recording-transcriber.ts). It is never
  // an operator's account, so never "not connected"; without the platform's
  // key it is not listed at all.
  const platform = new Set(deps.platformProviders().map((provider) => provider.trim().toLowerCase()));
  const isPlatform = (provider: string) => platform.has(provider.trim().toLowerCase());
  const platformKind = kindField(accountKindOf({ included: true }, undefined));
  const chosenProvider = audioEntries.find(
    (candidate) =>
      (candidate.type ?? (candidate.command ? "cli" : "provider")) === "provider" && candidate.provider?.trim(),
  );
  const transcribers = mediaWith((provider) => typeof provider.transcribeAudio === "function")
    .filter((provider) => !isVoiceOnlyProvider(provider) || isPlatform(provider))
    .toSorted((a, b) => Number(isPlatform(b)) - Number(isPlatform(a)));
  const voiceKeys = deps.voiceKeyProviders();
  // A provider not connected whose transcriber runs on its voice key (ElevenLabs,
  // voice/transcription-key.ts) is served by that key, an API key, as the media
  // runner's fallback reads it (provider-connection.ts) until phase 6.
  const onVoiceKey = (provider: string) => {
    const access = deps.connectionAccess(provider);
    return (
      !access.usable &&
      access.reason === "not-connected" &&
      mediaRegistry.get(provider)?.transcribesOnVoiceKey === true &&
      voiceKeys.has(provider)
    );
  };
  const fileAnswer = (purpose: "transcription" | "audio-description"): PurposeAnswer => ({
    providers: transcribers
      .map((provider) =>
        // Player One Provider's kind comes from the same rule as every other provider's: the platform supplying its key
        // is the fact that makes it included, so its label reads "Included" through AccountKindLabel.
        isPlatform(provider)
          ? entry(purpose, provider, { usable: true }, { label: PLAYER_ONE_VOICE_DISPLAY_NAME, ...platformKind })
          : onVoiceKey(provider)
            ? entry(purpose, provider, { usable: true }, ownKeyKind(provider))
            : // A transcription call takes its key from the connection (media-understanding/provider-connection.ts).
              entry(purpose, provider, deps.connectionAccess(provider), accountsKind(provider)),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) => {
        if (audioProvider === provider.provider) {
          return withCurrent(purpose, provider, audioSaved);
        }
        // No provider chosen: Player One Provider's default row is the one in effect.
        if (!chosenProvider && isPlatform(provider.provider) && provider.default) {
          return withCurrent(purpose, provider, provider.default);
        }
        return provider;
      }),
    ...(audioEntries.length > 0 && !single ? { custom: true as const } : {}),
  });

  // Voice: the providers a live call uses, with their own voice key.
  const voiceAnswer = (purpose: VoicePurpose): PurposeAnswer => ({
    providers: deps
      .voiceProviders()
      .map((provider) =>
        entry(
          purpose,
          provider,
          voiceKeys.has(provider)
            ? { usable: true }
            : { usable: false, reason: deps.hasProviderAuth(provider) ? "no-key" : "not-connected" },
          ownKeyKind(provider),
        ),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) => {
        // The installation's pick for this provider (agents.defaults.voiceModels).
        // One the provider no longer offers falls to the catalogue's default, as
        // the voice paths read it (voice-models.ts).
        const saved = cfg.agents?.defaults?.voiceModels?.[VOICE_MODELS_KEY[purpose]]?.[provider.provider]?.trim();
        if (!saved) {
          return provider;
        }
        const current = currentFor(purpose, provider.provider, provider.rows, saved);
        return {
          ...provider,
          current:
            current.status === "not-offered" && provider.default ? { ...current, row: provider.default } : current,
        };
      }),
  });

  // Embedding: the installation's embedding model (Admin > Embedding Models). The setting keeps an older
  // name, agents.defaults.memorySearch, and its providers are memory's adapter table (embedding-catalogue.ts),
  // named as that setting names them. Each embeds on its provider's connection, so connected is usable.
  const memorySearch = cfg.agents?.defaults?.memorySearch;
  const memoryProvider = memorySearch?.provider;
  const isEmbeddingAdapter = (id: string) =>
    deps.memoryEmbeddingProviders().some((memoryId) => memoryId === id || embeddingCatalogueProvider(memoryId) === id);
  const memoryModel = memorySearch?.model?.trim();
  const embedding: PurposeAnswer = {
    providers: deps
      .memoryEmbeddingProviders()
      .map((memoryId) => {
        const provider = embeddingCatalogueProvider(memoryId);
        const base = entry("embedding", provider, deps.connectionAccess(provider), {
          ...(memoryId === provider ? {} : { settingId: memoryId }),
          ...accountsKind(provider),
        });
        const saved = memoryProvider === memoryId ? memoryModel || base.default : undefined;
        return withCurrent("embedding", base, saved);
      })
      .filter((provider) => provider.rows.length > 0),
    // A local model, Ollama or a custom provider connection: set by hand, with no catalogue rows to show.
    ...(memoryProvider && memoryProvider !== "auto" && !isEmbeddingAdapter(memoryProvider)
      ? { custom: true as const }
      : {}),
  };

  // Web search: every search provider, each on its provider's connection (plan
  // one-provider-connection, phase 4), so it is usable exactly when the provider
  // access seam says that connection serves; those that run a model carry the
  // catalogue's row. A keyless provider (DuckDuckGo) has no account, so no kind.
  const search = cfg.tools?.web?.search as Record<string, unknown> | undefined;
  const configuredSearch = typeof search?.provider === "string" ? search.provider.trim().toLowerCase() : "";
  const webSearch: PurposeAnswer = {
    providers: deps.webSearchProviders(cfg).map((plugin) => {
      const connection = plugin.connection;
      const usable = connection ? deps.connectionAccess(connection) : { usable: true };
      const kind = connection ? accountsKind(connection) : {};
      if (!connection || curatedDefaultFor(connection, "web-search") === undefined) {
        // Named by the provider whose connection it runs on (`moonshot` for Kimi, whose
        // search id is also the Kimi Code provider's), with its search id as the setting.
        const settingId = connection && plugin.id !== connection ? { settingId: plugin.id } : {};
        return { provider: connection ?? plugin.id, label: plugin.label, rows: [], ...settingId, ...usable, ...kind };
      }
      const base = entry("web-search", connection, usable, {
        ...(plugin.id === connection ? {} : { settingId: plugin.id }),
        ...kind,
      });
      const scoped = search?.[plugin.id] as { model?: unknown } | undefined;
      const pluginConfig = resolveProviderWebSearchPluginConfig(cfg, plugin.pluginId);
      const model = [scoped?.model, pluginConfig?.model].find(
        (value): value is string => typeof value === "string" && value.trim() !== "",
      );
      return withCurrent(
        "web-search",
        base,
        configuredSearch === plugin.id ? (model?.trim() ?? base.default) : undefined,
      );
    }),
  };
  if (webSearch.providers.some((entry) => (entry.settingId ?? entry.provider) === configuredSearch)) {
    webSearch.configured = configuredSearch;
  }
  const active = deps.activeWebSearchProvider(cfg);
  if (active) {
    webSearch.active = active;
  }

  // Judgement: the providers the judge has an adapter for, usable by the judge's own rule
  // (connected, not switched off, an account that can serve), and the installation's
  // choice (agents.defaults.judgementModel) on the provider it names.
  const judgementChoice = splitRef(cfg.agents?.defaults?.judgementModel);
  const judgement: PurposeAnswer = {
    providers: inCatalogueOrder(deps.judgementProviders())
      .map((provider) =>
        entry(
          "judgement",
          provider,
          // The judge takes its key through the provider access seam, so the page answers as the seam does.
          deps.connectionAccess(provider),
          accountsKind(provider),
        ),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) =>
        withCurrent(
          "judgement",
          provider,
          judgementChoice?.provider === provider.provider ? judgementChoice.id : undefined,
        ),
      ),
  };

  return {
    revision: curatedCatalogueRevision(),
    purposes: {
      "image-description": imageDescription,
      "web-search": webSearch,
      "audio-description": fileAnswer("audio-description"),
      transcription: fileAnswer("transcription"),
      "realtime-transcription": voiceAnswer("realtime-transcription"),
      speech: voiceAnswer("speech"),
      narration: voiceAnswer("narration"),
      "realtime-voice": voiceAnswer("realtime-voice"),
      embedding,
      judgement,
    },
  };
}

export const modelPurposesHandlers: GatewayRequestHandlers = {
  "models.purposes": ({ respond }) => {
    try {
      respond(true, modelPurposesPayload());
    } catch (error) {
      respond(false, undefined, {
        code: "models_purposes_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
