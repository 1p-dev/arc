import { accountKindForCredential } from "../../agents/account-plan-predicate.js";
import { resolvePlayerOneCodingAgentDir } from "../../agents/agent-paths.js";
import { accountsModelYesCovers } from "../../agents/auth-profiles/allowed-model-account.js";
import { type CoveredAccount, coveredAccounts } from "../../agents/auth-profiles/covered-accounts.js";
import { profileIdsOfProvider } from "../../agents/auth-profiles/routability.js";
import {
  ensureAuthProfileStore,
  getAuthProfileStoreFileStamp,
  getAuthProfileStoreGeneration,
  withAuthProfileStoreReadScope,
} from "../../agents/auth-profiles/store.js";
import { autoHasRoutableChoice } from "../../agents/auto-model/available.js";
import { hasStaticProviderAuth } from "../../agents/model-auth.js";
import {
  accountKindServingKind,
  billingPhraseServingKind,
  ownerBillingPhraseOfProvider,
  providerDrawsPaidExtra,
} from "../../agents/model-billing.js";
import { getCatalogChangeGeneration } from "../../agents/providers/events.js";
import { getKnownProvider } from "../../agents/providers/known-providers.js";
import { connectionReasonOf, providerAccessStatus } from "../../agents/providers/provider-access.js";
import { getProvider, providersStoreRevision } from "../../agents/providers/store.js";
import type { KindOrder, ListedKind } from "../../agents/routing/kind-resolver.js";
import type { KindSources } from "../../agents/routing/kind-sources.js";
import {
  isHardPoolFenceId,
  readPoolAccountSetForDisplay,
  UNREADABLE_ACCOUNT_POOL_ID,
} from "../../agents/routing/pools-store.js";
import { routingStoreRevision } from "../../agents/routing/store.js";
import { pdfReadingKindOrder } from "../../agents/tools/pdf-kind.js";
import { resolveProviderWebSearchPluginConfig } from "../../agents/tools/web-search-provider-config.js";
import { currentTurnUseScope, runInTurnUseScope, runOutsideAnyTurn } from "../../agents/turn-use-scope.js";
import { accountKindOf, type AccountKind } from "../../canon/account-kind.js";
import type { BillingPhrase } from "../../canon/billing-phrase.js";
import { isPlayerOneTrialProvider } from "../../canon/player-one-plans.js";
import { PLAYER_ONE_VOICE_DISPLAY_NAME, isVoiceOnlyProvider } from "../../canon/player-one-voice.js";
import type { RoutingKind } from "../../canon/routing-kinds.js";
import {
  realtimeCallProviders,
  speaksOnLiveCalls,
  VOICE_CALL_PROVIDERS,
  VOICE_TUNNEL_CAPABILITY_REALTIME_XAI,
  VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE,
} from "../../canon/voice-speech-models.js";
import { type ModelKind, type SpeechRow, type VoiceDetail, kindOfPurpose } from "../../catalog/catalogue-format.js";
import {
  curatedCanonicalModelId,
  curatedCatalogueRevision,
  curatedDefaultFor,
  curatedDispatchModelId,
  curatedImageGenerationChain,
  curatedKindDispatchId,
  curatedKindModel,
  curatedKindModels,
  curatedProviderIds,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "../../catalog/curated-models.js";
import { type PlayerOneConfig, loadConfig } from "../../config/config.js";
import type { VoiceModelsConfig } from "../../config/types.agent-defaults.js";
import type { EmbeddingBinding } from "../../embeddings/binding.js";
import { embeddingCatalogueProvider, REMOTE_EMBEDDING_PROVIDERS } from "../../embeddings/catalogue.js";
import { embeddingKindOrder } from "../../embeddings/kind.js";
import { embeddingRowKeys } from "../../embeddings/turned-off.js";
import { imageGenerationProviderAccess } from "../../image-generation/access.js";
import { imageGenerationKindOrder } from "../../image-generation/image-kind.js";
import { getImageGenerationProvider } from "../../image-generation/provider-registry.js";
import { recordLoopHolder } from "../../infra/loop-holders.js";
import {
  decisionsEndpointFor,
  judgementDefaultFor,
  judgementOfferedModelIds,
} from "../../judge/judgement-providers.js";
import {
  judgementAdapterProviders,
  judgementKindOrder,
  productionDeps as judgeProductionDeps,
} from "../../judge/service.js";
import { defaultImageModelFor } from "../../media-understanding/defaults.js";
import { mediaKindOrder } from "../../media-understanding/media-kind.js";
import {
  buildMediaUnderstandingRegistry,
  normalizeMediaProviderId,
} from "../../media-understanding/provider-registry.js";
import {
  listManagedInfrastructureProviders,
  productionRecordingTranscriberDeps,
  transcriptionKindOrder,
} from "../../media-understanding/recording-transcriber.js";
import { resolveConfiguredEntries } from "../../media-understanding/resolve.js";
import { transcribesFiles } from "../../media-understanding/transcribes-files.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import type { SpeechProviderPlugin } from "../../plugins/types.js";
import { sortWebSearchProvidersForAutoDetect } from "../../plugins/web-search-providers.shared.js";
import { fileChatMeaningStore } from "../../search/chat-meaning/state.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { listSpeechProviders } from "../../tts/provider-registry.js";
import { speechKindOrder, speechProviderName, speechRowKey, speechRowProvider } from "../../tts/speech-kind.js";
import { resolveTtsConfig } from "../../tts/tts.js";
import { callListeningKindOrder } from "../../voice/call-listening-kind.js";
import { liveVoiceKindOrder } from "../../voice/live-voice-kind.js";
import { realtimeKindOrder } from "../../voice/realtime-kind.js";
import { AUDIO_SAY_PROVIDERS } from "../../voice/resolver/audio-say.js";
import { voiceBotSupports, voiceTunnelSlot } from "../../voice/tunnel-slot.js";
import { listWebSearchProviders, webSearchCandidates } from "../../web-search/runtime.js";
import {
  markMeaningIndex,
  purposeLists,
  type PurposeListRowBilling,
  type PurposeLists,
} from "./model-purpose-lists.js";
import type { GatewayRequestHandlers } from "./types.js";
import { resolveCallerTurnUseContext } from "./voice-dictation.js";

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
  "image-generation",
  "image-description",
  "video-description",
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
   * Spoken replies: false when a live call cannot speak with it (no socket the
   * connected voice-bot speaks for its provider serves it), so calls speak
   * with the provider's default instead. Absent: calls can, or it is not known.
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
  /** The operator switched the provider, or every account it has, off on the Accounts page, and this use honours that. */
  | "switched-off"
  /** Connected, but none of its accounts can serve right now (cooling down or failed). */
  | "unavailable"
  /** Connected only by a sign-in, and this use needs an API key on the same provider (the provider access seam's answer). */
  | "needs-api-key"
  /** Every account that could serve is off for other people's use, and the turn came from outside (T-1207). */
  | "not-for-others"
  /** Every account that could serve is off for unattended work, and nobody is watching the turn (T-1207). */
  | "not-for-unattended"
  /** The account placed for this use can't serve, and the others are only used when picked (T-1207). */
  | "only-when-picked"
  /** The pool the turn pays from holds none of the provider's accounts, or has this use switched off (the seam's answer). */
  | "not-in-pool";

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
  /** The id the setting uses for this provider, when it differs (the embedding adapter calls Google `gemini`, web search calls xAI `grok`). */
  settingId?: string;
  /** A display name, for a provider the catalogue has no file for (a web-search provider that runs no model), or Player One Voice's. */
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
   * provider. Voice runs on the provider's API-key account (the seam serves
   * no sign-in); any other use on the provider's own accounts. Absent for a
   * provider the catalogue has no file for.
   */
  accountKind?: AccountKind;
  /** An account serving this use can bill past its plan, so a plan's row reads "Plan, can cost extra". */
  chargedApart?: true;
};

export type PurposeAnswer = {
  providers: PurposeProvider[];
  /** The setting holds something this list cannot show as one pick (a hand-made list, a local model). */
  custom?: true;
  /** Web search: the first search provider the operator placed in the routable list (its `settingId` or `provider`). */
  configured?: string;
  /** Web search: the search provider in effect (its `settingId` or `provider`): the first in the routable list that can serve. */
  active?: string;
  /** A kind with two lists (decision models, web search, images, media and spoken replies): the lists, from the kind resolver (agents/routing/kind-resolver.ts). */
  lists?: PurposeLists;
};

export type ModelPurposesPayload = {
  revision: number;
  purposes: Record<ModelPurpose, PurposeAnswer>;
  /**
   * Live voice's lists (voice/live-voice-kind.ts): the providers a call for an agent with no voice of its own can
   * start on, in order. Not a purpose of its own: the provider's models are chosen on the purposes above.
   */
  liveVoice?: { lists: PurposeLists };
  /**
   * The installation's call mode (`agents.defaults.callMode`, voice routing phase 3): the mode of a call whose agent
   * names none of its own. Absent: chained.
   */
  callMode?: "chained" | "realtime";
  /**
   * Reading PDFs' lists (agents/tools/pdf-kind.ts): the chat models the `pdf` tool reads a document with, in order,
   * for the PDFs list on the Vision tab. Not a purpose of its own: the rows are chat models, on chat's own dispatch.
   */
  pdfReading?: { lists: PurposeLists };
  /**
   * Auto (agents/auto-model/available.ts): `routable` is whether the rule lets Auto choose any chat model by itself.
   * While it is false Auto does not start, and the chat picker and the Auto pick switch do not offer it. Left out when
   * the stores could not be read, and by a gateway from before 4.0.29.
   */
  auto?: { routable: boolean };
};

/** What the answer reads besides the catalogue; tests replace these. */
export type ModelPurposesDeps = {
  cfg: PlayerOneConfig;
  hasProviderAuth: (provider: string) => boolean;
  isSwitchedOff: (provider: string) => boolean;
  /** Why the pool of the chat the answer is for lets none of the provider's accounts serve. Absent: no such chat. */
  poolBlock?: (provider: string) => "not-in-pool" | "unavailable" | undefined;
  mediaProviders: () => MediaUnderstandingProvider[];
  /** Providers holding a key the platform supplies: Player One Voice, when this instance has it. */
  platformProviders: () => readonly string[];
  /** The live call providers, or those offered for one voice purpose (`voiceProvidersFor`). */
  voiceProviders: (purpose?: VoicePurpose) => readonly string[];
  embeddingAdapters: () => readonly string[];
  /**
   * Whether a provider's connection can serve a part other than chat, by the
   * provider access seam (agents/providers/provider-access.ts), which reads
   * the connection and nothing else: embeddings and decision models are
   * reached through it, so their pages answer as it does.
   */
  connectionAccess: (provider: string) => { usable: true } | { usable: false; reason: PurposeUnusableReason };
  judgementProviders: () => string[];
  /** The provider's account kind from its stored accounts (agents/model-billing.ts). Absent: none is known. */
  /** The kind of the accounts of `provider` that serve `kind` (the use a row is listed for), not its best account. */
  accountKind?: (provider: string, kind: RoutingKind, modelId?: string) => AccountKind | undefined;
  /** Whether an account of the provider serving the kind can bill past its plan (`model-billing.ts`). */
  chargedApart?: (provider: string, kind: RoutingKind, modelId?: string) => boolean;
  /** Explicit owner-set billing phrase for a router/custom row, or undefined when unset/not configurable. */
  ownerBillingPhrase?: (provider: string, kind: RoutingKind, modelId?: string) => BillingPhrase | undefined;
  /** The accounts allowing a model that waits for its own yes covers. Absent: none. */
  allowAccounts?: (provider: string, kind: RoutingKind, modelId: string) => CoveredAccount[];
  webSearchProviders: (cfg: PlayerOneConfig) => ReturnType<typeof listWebSearchProviders>;
  /** The Web Search lists' order (kind resolver). Absent: read from the stores. */
  webSearchOrder?: (cfg: PlayerOneConfig, providers: ReturnType<typeof listWebSearchProviders>) => KindOrder;
  /** The Decision Models lists' order (kind resolver). Absent: read from the stores. */
  judgementOrder?: (cfg: PlayerOneConfig) => KindOrder;
  /** What the four media kinds' lists read besides the providers: the placement, the provider order, the ignore. Absent: the routing store. */
  kindSources?: (kind: ListedKind) => KindSources;
  /** The Image Models Generation list's order (kind resolver). Absent: read from the stores. */
  imageGenerationOrder?: (cfg: PlayerOneConfig) => KindOrder;
  /** Whether an image adapter can generate now, by the provider's id; undefined when it has no adapter. Absent: asked of the adapters. */
  imageGenerationAccess?: (provider: string) => { ok: true } | { ok: false; reason: PurposeUnusableReason } | undefined;
  /** The Vision tab's Images list's order (kind resolver). Absent: read from the stores. */
  imageDescriptionOrder?: (cfg: PlayerOneConfig, registry: Map<string, MediaUnderstandingProvider>) => KindOrder;
  /** The Vision tab's Video list's order (kind resolver). Absent: read from the stores. */
  videoDescriptionOrder?: (cfg: PlayerOneConfig, registry: Map<string, MediaUnderstandingProvider>) => KindOrder;
  /** The Voice Models Spoken replies list's order (kind resolver). Absent: read from the stores. */
  speechOrder?: (cfg: PlayerOneConfig, providers: readonly SpeechProviderPlugin[]) => KindOrder;
  /** The registered speech providers, the rows of the Spoken replies list. Absent: the registry's. */
  speechProviders?: () => readonly SpeechProviderPlugin[];
  /** The Embedding Models list's order (kind resolver). Absent: read from the stores. */
  embeddingOrder?: (cfg: PlayerOneConfig) => KindOrder;
  /** The model Search chats by meaning is built on, while it is on. Absent: none. */
  meaningIndex?: () => Pick<EmbeddingBinding, "provider" | "model"> | null;
  /** The Voice Models Live voice list's order (kind resolver). Absent: read from the stores. */
  liveVoiceOrder?: (cfg: PlayerOneConfig) => KindOrder;
  pdfReadingOrder?: (cfg: PlayerOneConfig) => KindOrder;
  /** Whether Auto has a chat model the rule lets it choose by itself. Absent: `auto` is left out of the answer. */
  autoHasRoutableChoice?: (cfg: PlayerOneConfig) => boolean;
  /** The Voice Models Transcription list's order (kind resolver). Absent: read from the stores. */
  transcriptionOrder?: (cfg: PlayerOneConfig, registry: Map<string, MediaUnderstandingProvider>) => KindOrder;
};

function productionDeps(
  cfg: PlayerOneConfig = loadConfig(),
  agentDir = resolvePlayerOneCodingAgentDir(),
): ModelPurposesDeps {
  const hasAuthMemo = new Map<string, boolean>();
  const switchedOffMemo = new Map<string, boolean>();
  const connectionAccessMemo = new Map<string, { usable: true } | { usable: false; reason: PurposeUnusableReason }>();
  const accountKindMemo = new Map<string, AccountKind | undefined>();
  const chargedApartMemo = new Map<string, boolean>();
  const ownerBillingMemo = new Map<string, BillingPhrase | undefined>();
  const voiceProvidersMemo = new Map<string, readonly string[]>();
  let allowStoreMemo: ReturnType<typeof ensureAuthProfileStore> | undefined;
  let mediaProvidersMemo: MediaUnderstandingProvider[] | undefined;
  let platformProvidersMemo: readonly string[] | undefined;

  return {
    cfg,
    autoHasRoutableChoice,
    hasProviderAuth: (provider) => {
      const cached = hasAuthMemo.get(provider);
      if (cached !== undefined) {
        return cached;
      }
      let result: boolean;
      try {
        result = hasStaticProviderAuth({ provider, cfg, agentDir });
      } catch {
        result = false;
      }
      hasAuthMemo.set(provider, result);
      return result;
    },
    isSwitchedOff: (provider) => {
      const cached = switchedOffMemo.get(provider);
      if (cached !== undefined) {
        return cached;
      }
      let result: boolean;
      try {
        result = getProvider(provider)?.enabled === false;
      } catch {
        // No providers store (embedded and test contexts): no operator override.
        result = false;
      }
      switchedOffMemo.set(provider, result);
      return result;
    },
    poolBlock: (provider) => {
      const poolId = currentTurnUseScope()?.poolId;
      if (!isHardPoolFenceId(poolId)) {
        return undefined;
      }
      const accounts = profileIdsOfProvider(ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }), provider);
      const inPool = readPoolAccountSetForDisplay(poolId);
      if (accounts.length === 0 || accounts.some((profileId) => inPool?.has(profileId))) {
        return undefined;
      }
      return poolId === UNREADABLE_ACCOUNT_POOL_ID ? "unavailable" : "not-in-pool";
    },
    mediaProviders: () => {
      if (!mediaProvidersMemo) {
        mediaProvidersMemo = [...buildMediaUnderstandingRegistry().values()];
      }
      return mediaProvidersMemo;
    },
    platformProviders: () => {
      if (!platformProvidersMemo) {
        platformProvidersMemo = listManagedInfrastructureProviders();
      }
      return platformProvidersMemo;
    },
    voiceProviders: (purpose) => {
      const key = purpose ?? "";
      const cached = voiceProvidersMemo.get(key);
      if (cached) {
        return cached;
      }
      const result = voiceProvidersFor(purpose);
      voiceProvidersMemo.set(key, result);
      return result;
    },
    embeddingAdapters: () => REMOTE_EMBEDDING_PROVIDERS,
    meaningIndex: () => {
      const { on, binding } = fileChatMeaningStore.read();
      return on ? binding : null;
    },
    connectionAccess: (provider) => {
      const cached = connectionAccessMemo.get(provider);
      if (cached) {
        return cached;
      }
      const status = providerAccessStatus({ provider, cfg, agentDir });
      const result = status.ok
        ? ({ usable: true } as const)
        : ({ usable: false, reason: connectionReasonOf(status.reason) } as const);
      connectionAccessMemo.set(provider, result);
      return result;
    },
    judgementProviders: judgementAdapterProviders,
    accountKind: (provider, kind, modelId) => {
      const key = `${provider}\0${kind}\0${modelId ?? ""}`;
      if (accountKindMemo.has(key)) {
        return accountKindMemo.get(key);
      }
      let result: AccountKind | undefined;
      try {
        result = accountKindServingKind(provider, kind, modelId);
      } catch {
        result = undefined;
      }
      accountKindMemo.set(key, result);
      return result;
    },
    chargedApart: (provider, kind, modelId) => {
      const key = `${provider}\0${kind}\0${modelId ?? ""}`;
      const cached = chargedApartMemo.get(key);
      if (cached !== undefined) {
        return cached;
      }
      let result: boolean;
      try {
        result = providerDrawsPaidExtra(provider, kind, modelId);
      } catch {
        result = false;
      }
      chargedApartMemo.set(key, result);
      return result;
    },
    ownerBillingPhrase: (provider, kind, modelId) => {
      const key = `${provider}\0${kind}\0${modelId ?? ""}`;
      if (ownerBillingMemo.has(key)) {
        return ownerBillingMemo.get(key);
      }
      let result: BillingPhrase | undefined;
      try {
        result = ownerBillingPhraseOfProvider(provider, kind, modelId);
      } catch {
        result = undefined;
      }
      ownerBillingMemo.set(key, result);
      return result;
    },
    allowAccounts: (provider, kind, modelId) => {
      try {
        allowStoreMemo ??= ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
        const rowPhrase = () => billingPhraseServingKind(provider, kind, modelId);
        const ids = accountsModelYesCovers(allowStoreMemo, { provider, kind, modelId, rowPhrase });
        return coveredAccounts(allowStoreMemo, ids, modelId);
      } catch {
        // The write asks again on the store itself: without the accounts here it refuses, and nothing bills.
        return [];
      }
    },
    webSearchProviders: (config) => listWebSearchProviders({ config }),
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
export type VoicePurpose = "speech" | "narration" | "realtime-transcription" | "realtime-voice";

/**
 * The live call providers, or those a voice purpose's picks are offered for: a
 * call provider is offered only for what runs on it. Narration is `audio_say`'s,
 * so it is offered for a Spoken replies provider `audio_say` renders on
 * (`AUDIO_SAY_PROVIDERS`), and the realtime pick is offered for each provider
 * the connected voice-bot runs realtime calls on (`realtimeCallProviders`).
 */
export function voiceProvidersFor(
  purpose?: VoicePurpose,
  speechProviders: () => readonly SpeechProviderPlugin[] = listSpeechProviders,
): readonly string[] {
  if (purpose === "narration") {
    const spoken = new Set(speechProviders().map(speechRowProvider));
    const renders = new Set<string>(AUDIO_SAY_PROVIDERS);
    return VOICE_CALL_PROVIDERS.filter((provider) => spoken.has(provider) && renders.has(provider));
  }
  if (purpose === "realtime-voice") {
    const realtime = new Set(realtimeCallProviders(voiceBotSupports));
    return VOICE_CALL_PROVIDERS.filter((provider) => realtime.has(provider));
  }
  return VOICE_CALL_PROVIDERS;
}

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
    // A live call streams, so only a streaming row can listen on one; a file needs a row that takes files.
    const usable =
      purpose === "realtime-transcription"
        ? rows.filter((row) => "realtime" in row && row.realtime)
        : purpose === "transcription"
          ? rows.filter((row) => transcribesFiles(provider, row.id))
          : rows;
    // Spoken replies are a live call's too: a row no socket the connected
    // voice-bot speaks serves is still offered (audio_say and channel replies
    // use it) and marked. A voice-bot that speaks Text to Dialogue takes
    // Eleven v4, so the mark follows the voice-bot.
    return usable.map((row) =>
      purpose === "speech" && kind === "speech" && !speaksOnLiveCalls(provider, row as SpeechRow, voiceBotSupports)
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
  return curatedDefaultFor(provider, purpose as Exclude<ModelPurpose, "image-generation" | "judgement">);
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

/** Whether an image adapter can generate now, by the provider's id: the check `image_generate` makes. Undefined for a provider with no adapter. */
function imageGenerationAccess(
  cfg: PlayerOneConfig,
  provider: string,
): { ok: true } | { ok: false; reason: PurposeUnusableReason } | undefined {
  try {
    const adapter = getImageGenerationProvider(provider, cfg);
    return adapter
      ? imageGenerationProviderAccess({ provider: adapter, cfg, agentDir: resolvePlayerOneCodingAgentDir() })
      : undefined;
  } catch {
    return undefined;
  }
}

/** What a use on the provider access seam runs on: an API-key account, whatever the provider's chat accounts are. */
const API_KEY_ACCOUNT = { type: "api_key" } as const;

const MODEL_PURPOSES_CACHE_TTL_MS = 5_000;

type ModelPurposesCacheEntry = {
  cfg: PlayerOneConfig;
  agentDir: string;
  catalogueRevision: number;
  catalogChangeGeneration: number;
  routingRevision: number;
  providersRevision: number;
  /** When Search chats by meaning last changed its switch or its model: the embedding rows are marked by it. */
  meaningIndexChangedAt: string | undefined;
  authGeneration: number;
  authFileStamp: string;
  voiceClient: unknown;
  voiceCapabilitiesMask: number;
  builtAtMs: number;
  payload: ModelPurposesPayload;
};

type ModelPurposesCacheState = {
  entry: ModelPurposesCacheEntry | null;
  buildCount: number;
};

function modelPurposesCache(): ModelPurposesCacheState {
  return resolveGlobalSingleton<ModelPurposesCacheState>(Symbol.for("player-one.gateway.model-purposes-cache"), () => ({
    entry: null,
    buildCount: 0,
  }));
}

function voiceCapabilitiesMask(): number {
  return (
    (voiceBotSupports(VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE) ? 1 : 0) |
    (voiceBotSupports(VOICE_TUNNEL_CAPABILITY_REALTIME_XAI) ? 2 : 0)
  );
}

/** Test helper: drop the cached `models.purposes` payload and reset its build counter. */
export function clearModelPurposesCacheForTests(): void {
  const cache = modelPurposesCache();
  cache.entry = null;
  cache.buildCount = 0;
}

/** Test/diagnostic helper: how many times the production `models.purposes` payload was built. */
export function getModelPurposesCacheBuildCountForTests(): number {
  return modelPurposesCache().buildCount;
}

/**
 * Synchronous, and it asks the accounts store per purpose, provider and kind:
 * open a read scope here so every caller (`models.purposes`, `kind-positions`,
 * `provider-readd-notice`, `needs-ok-boot-check`) loads the accounts store once
 * per payload (reentrant when a caller already holds an outer scope).
 *
 * Production (no-arg) calls share one installation-wide revision-keyed cache
 * (catalogue, config object identity, agentDir, auth store generation + file
 * stamp, routing store revision, providers store revision, the last change of
 * Search chats by meaning, voice-bot tunnel capabilities, and a 5 s safety TTL
 * for cooldown expiry). Multi-tab bursts at the same revision pay one build and
 * serve the rest in <0.1 ms.
 */
export function modelPurposesPayload(deps?: ModelPurposesDeps): ModelPurposesPayload {
  // The operator's model pages, for no turn: a run that asks (an agent's tool) never shapes the shared cache (T-1207).
  return runOutsideAnyTurn(() => modelPurposesPayloadForNoTurn(deps));
}

/**
 * The same lists for a chat on a named pool: what a job in that chat would try, so an agent asking reads the order its
 * own calls take. Built for each call, since the shared cache holds the pages' answer, which is for no chat.
 */
function modelPurposesPayloadForPool(poolId: string): ModelPurposesPayload {
  return runOutsideAnyTurn(() =>
    runInTurnUseScope({ unattended: false, outside: false, poolId }, () =>
      withAuthProfileStoreReadScope(() => buildModelPurposesPayload(productionDeps())),
    ),
  );
}

function modelPurposesPayloadForNoTurn(deps?: ModelPurposesDeps): ModelPurposesPayload {
  if (deps) {
    return withAuthProfileStoreReadScope(() => buildModelPurposesPayload(deps));
  }
  const cache = modelPurposesCache();
  const cfg = loadConfig();
  const agentDir = resolvePlayerOneCodingAgentDir();
  const now = Date.now();
  const catalogueRevision = curatedCatalogueRevision();
  const catalogChangeGeneration = getCatalogChangeGeneration();
  const routingRevision = routingStoreRevision();
  const providersRevision = providersStoreRevision();
  const meaningIndexChangedAt = fileChatMeaningStore.read().changedAt;
  const authGeneration = getAuthProfileStoreGeneration();
  const authFileStamp = getAuthProfileStoreFileStamp(agentDir, now);
  const voiceClient = voiceTunnelSlot().client;
  const voiceMask = voiceCapabilitiesMask();
  const cached = cache.entry;
  if (
    cached &&
    authFileStamp !== undefined &&
    now - cached.builtAtMs < MODEL_PURPOSES_CACHE_TTL_MS &&
    cached.cfg === cfg &&
    cached.agentDir === agentDir &&
    cached.catalogueRevision === catalogueRevision &&
    cached.catalogChangeGeneration === catalogChangeGeneration &&
    cached.routingRevision === routingRevision &&
    cached.providersRevision === providersRevision &&
    cached.meaningIndexChangedAt === meaningIndexChangedAt &&
    cached.authGeneration === authGeneration &&
    cached.authFileStamp === authFileStamp &&
    cached.voiceClient === voiceClient &&
    cached.voiceCapabilitiesMask === voiceMask
  ) {
    return cached.payload;
  }
  const startedAt = Date.now();
  const payload = withAuthProfileStoreReadScope(() => buildModelPurposesPayload(productionDeps(cfg, agentDir)));
  recordLoopHolder("rpc:models.purposes", Date.now() - startedAt);
  cache.buildCount += 1;
  // Skip caching while `auth-profiles.json` is inside the settle window (`authFileStamp === undefined`).
  // Keep the pre-read `authFileStamp` so a concurrent write during the build invalidates on next read,
  // while reading post-build SQLite revisions so lazy store open (0 -> 1) serves as a hit on call #2.
  if (authFileStamp !== undefined) {
    cache.entry = {
      cfg,
      agentDir,
      catalogueRevision: curatedCatalogueRevision(),
      catalogChangeGeneration: getCatalogChangeGeneration(),
      routingRevision: routingStoreRevision(),
      providersRevision: providersStoreRevision(),
      meaningIndexChangedAt,
      authGeneration: getAuthProfileStoreGeneration(),
      authFileStamp,
      voiceClient: voiceTunnelSlot().client,
      voiceCapabilitiesMask: voiceCapabilitiesMask(),
      builtAtMs: Date.now(),
      payload,
    };
  } else {
    cache.entry = null;
  }
  return payload;
}

function buildModelPurposesPayload(deps: ModelPurposesDeps): ModelPurposesPayload {
  const { cfg } = deps;
  // The providers a call and Fast voice run on, so each voice list's row says what it is used for.
  const voiceCalls = { calls: deps.voiceProviders(), fastVoice: deps.voiceProviders("realtime-voice") };
  // The kind each list shows beside a provider: its own accounts' for a use
  // that runs on them, an API key's for one that reads a key of its own.
  const accountsKind = (provider: string, kind: RoutingKind) => ({
    ...kindField(deps.accountKind?.(provider, kind)),
    ...(deps.chargedApart?.(provider, kind) ? { chargedApart: true as const } : {}),
  });
  const apiKeyKind = (provider: string) => kindField(accountKindForCredential(provider, API_KEY_ACCOUNT));
  const accountFor = (provider: string) => {
    const reason = deps.hasProviderAuth(provider) ? deps.poolBlock?.(provider) : ("not-connected" as const);
    return reason ? { usable: false, reason } : { usable: true };
  };
  const media = deps.mediaProviders();
  const mediaRegistry = new Map(media.map((provider) => [provider.id, provider] as const));
  const mediaWith = (can: (provider: MediaUnderstandingProvider) => boolean) =>
    inCatalogueOrder(media.filter(can).map((provider) => provider.id));

  const mediaRegistryNormalised = new Map(
    media.map((provider) => [normalizeMediaProviderId(provider.id), provider] as const),
  );
  const commandLineEntries = (capability: "image" | "audio" | "video") =>
    resolveConfiguredEntries({
      cfg,
      capability,
      config: cfg.tools?.media?.[capability],
      providerRegistry: mediaRegistry,
    });

  // Image description: the models inbound images and the image tool describe with, in the Vision tab's Images list.
  // The first row the operator placed is what the old one-pick setting was.
  const imageOrder =
    deps.imageDescriptionOrder?.(cfg, mediaRegistryNormalised) ??
    mediaKindOrder("image-description", {
      cfg,
      ...(deps.kindSources ? { sources: deps.kindSources("image-description") } : {}),
      registry: mediaRegistryNormalised,
      managedProviders: deps.platformProviders,
      // Chat's own dispatch serves it (a sign-in does), and the provider's switch holds.
      blockOf: (provider) =>
        deps.isSwitchedOff(provider) ? "switched-off" : deps.hasProviderAuth(provider) ? undefined : "not-connected",
    });
  const imageModel = splitRef(imageOrder.placedFirst?.key);
  const imageDescription: PurposeAnswer = {
    providers: mediaWith((provider) => typeof provider.describeImage === "function")
      .map((provider) =>
        entry(
          "image-description",
          provider,
          // Chat's own dispatch serves it (a sign-in does), and the provider's switch holds.
          deps.isSwitchedOff(provider) ? { usable: false, reason: "switched-off" as const } : accountFor(provider),
          accountsKind(provider, "image-description"),
        ),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) =>
        withCurrent(
          "image-description",
          provider,
          imageModel?.provider === provider.provider ? imageModel.id : undefined,
        ),
      ),
    // Command-line describers the operator wrote run before the list.
    ...(commandLineEntries("image").length > 0 ? { custom: true as const } : {}),
  };
  const allowAccountsFor = (kind: RoutingKind): PurposeListRowBilling => ({
    allowAccounts: (p, m) => deps.allowAccounts?.(p, kind, m) ?? [],
  });
  const rowBillingFor = (kind: RoutingKind): PurposeListRowBilling => ({
    ...allowAccountsFor(kind),
    accountKind: deps.accountKind ? (p, m) => deps.accountKind?.(p, kind, m) : undefined,
    chargedApart: deps.chargedApart ? (p, m) => deps.chargedApart?.(p, kind, m) === true : undefined,
    ownerBilling: deps.ownerBillingPhrase ? (p, m) => deps.ownerBillingPhrase?.(p, kind, m) : undefined,
  });
  imageDescription.lists = purposeLists(
    "image-description",
    imageOrder,
    imageDescription.providers,
    undefined,
    rowBillingFor("image-description"),
  );

  // Video description: the models inbound video is described with, in the Vision tab's Video list.
  const videoOrder =
    deps.videoDescriptionOrder?.(cfg, mediaRegistryNormalised) ??
    mediaKindOrder("video-description", {
      cfg,
      ...(deps.kindSources ? { sources: deps.kindSources("video-description") } : {}),
      registry: mediaRegistryNormalised,
      managedProviders: deps.platformProviders,
      blockOf: (provider) => {
        const answer = deps.connectionAccess(provider);
        return answer.usable ? undefined : answer.reason;
      },
    });
  const videoModel = splitRef(videoOrder.placedFirst?.key);
  const videoDescription: PurposeAnswer = {
    providers: mediaWith((provider) => typeof provider.describeVideo === "function")
      .map((provider) =>
        entry(
          "video-description",
          provider,
          deps.connectionAccess(provider),
          accountsKind(provider, "video-description"),
        ),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) =>
        withCurrent(
          "video-description",
          provider,
          videoModel?.provider === provider.provider ? videoModel.id : undefined,
        ),
      ),
    ...(commandLineEntries("video").length > 0 ? { custom: true as const } : {}),
  };
  videoDescription.lists = purposeLists(
    "video-description",
    videoOrder,
    videoDescription.providers,
    undefined,
    rowBillingFor("video-description"),
  );

  // Transcription of files, by a transcription row or (Google) a chat row marked for audio, in the Voice Models
  // Transcription list. The first row the operator placed is what the old one-pick setting was.
  // The one builder of transcription's rows, the call's (recording-transcriber.ts), so the page shows what a call tries.
  const transcriptionSources = deps.kindSources?.("transcription");
  const transcriptionOrder =
    deps.transcriptionOrder?.(cfg, mediaRegistryNormalised) ??
    transcriptionKindOrder(cfg, {
      ...productionRecordingTranscriberDeps,
      mediaProviders: () => [...mediaRegistryNormalised.values()],
      managedProviders: () => [...deps.platformProviders()],
      blockOf: (provider) => {
        const answer = deps.connectionAccess(provider);
        return answer.usable ? undefined : answer.reason;
      },
      ...(transcriptionSources
        ? {
            stored: transcriptionSources.stored,
            ignored: transcriptionSources.ignored,
            providerOrder: () => [...transcriptionSources.providerOrder()],
          }
        : {}),
    });
  const transcriptionChoice = splitRef(transcriptionOrder.placedFirst?.key);
  // Player One Voice (canon/player-one-voice.ts), the provider holding the key the
  // platform supplies, is listed FIRST, as "Player One Voice" with its "Included"
  // label, and is the one in effect while the operator has chosen no provider:
  // it is what a recording then goes to (recording-transcriber.ts). It is never
  // an operator's account, so never "not connected"; without the platform's
  // key it is not listed at all.
  const platform = new Set(deps.platformProviders().map((provider) => provider.trim().toLowerCase()));
  const isPlatform = (provider: string) => platform.has(provider.trim().toLowerCase());
  const platformKind = kindField(accountKindOf({ included: true }, undefined));
  const transcribers = mediaWith((provider) => typeof provider.transcribeAudio === "function")
    .filter((provider) => !isVoiceOnlyProvider(provider) || isPlatform(provider))
    .toSorted((a, b) => Number(isPlatform(b)) - Number(isPlatform(a)));
  const fileAnswer = (purpose: "transcription" | "audio-description"): PurposeAnswer => ({
    providers: transcribers
      .map((provider) =>
        // Player One Voice's kind comes from the same rule as every other provider's: the platform supplying its key
        // is the fact that makes it included, so its label reads "Included" through AccountKindLabel.
        isPlatform(provider)
          ? entry(purpose, provider, { usable: true }, { label: PLAYER_ONE_VOICE_DISPLAY_NAME, ...platformKind })
          : // A transcription call takes its key from the connection (media-understanding/provider-connection.ts).
            entry(purpose, provider, deps.connectionAccess(provider), accountsKind(provider, "transcription")),
      )
      .filter((provider) => provider.rows.length > 0)
      .map((provider) => {
        if (transcriptionChoice?.provider === provider.provider) {
          return withCurrent(purpose, provider, transcriptionChoice.id);
        }
        // Nothing placed: Player One Voice's default row is the one in effect.
        if (!transcriptionOrder.placedFirst && isPlatform(provider.provider) && provider.default) {
          return withCurrent(purpose, provider, provider.default);
        }
        return provider;
      }),
    ...(commandLineEntries("audio").length > 0 ? { custom: true as const } : {}),
  });
  const transcription = fileAnswer("transcription");
  const audioDescription = fileAnswer("audio-description");
  // The list names Google's marked audio row beside the transcription rows, so its providers are one answer.
  transcription.lists = purposeLists(
    "transcription",
    transcriptionOrder,
    [
      ...transcription.providers,
      ...audioDescription.providers.filter(
        (provider) => !transcription.providers.some((seen) => seen.provider === provider.provider),
      ),
    ],
    voiceCalls,
    allowAccountsFor("transcription"),
  );

  // Image generation: the models `image_generate` draws with, in the Image Models Generation list. A row is a model
  // on an image adapter (the ChatGPT sign-in's included); the first row the operator placed is the old pick.
  const imageGenAccessMemo = new Map<string, { ok: true } | { ok: false; reason: PurposeUnusableReason } | undefined>();
  const resolveImageGenAccess = (provider: string) => {
    if (deps.imageGenerationAccess) {
      return deps.imageGenerationAccess(provider);
    }
    if (imageGenAccessMemo.has(provider)) {
      return imageGenAccessMemo.get(provider);
    }
    const result = imageGenerationAccess(cfg, provider);
    imageGenAccessMemo.set(provider, result);
    return result;
  };
  const imageGenerationOrder =
    deps.imageGenerationOrder?.(cfg) ??
    imageGenerationKindOrder({
      cfg,
      ...(deps.kindSources ? { sources: deps.kindSources("image-generation") } : {}),
      accessOf: (adapter) => {
        const answer = resolveImageGenAccess(adapter.id);
        return answer ?? { ok: false as const, reason: "not-connected" };
      },
    });
  const imageGenerationChoice = splitRef(imageGenerationOrder.placedFirst?.key);
  // The rows turned off too, so Turned off names each model as the lists do, and keeps a provider all of whose rows are off.
  const generationRows = [
    ...imageGenerationOrder.routable,
    ...imageGenerationOrder.notRoutable,
    ...imageGenerationOrder.off,
  ].map((state) => state.row);
  const generationDefaults = new Map(
    curatedImageGenerationChain().map((ref) => [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)]),
  );
  const imageGeneration: PurposeAnswer = {
    providers: [...new Set(generationRows.map((row) => row.provider))].map((provider) => {
      const rows = generationRows
        .filter((row) => row.provider === provider)
        .map((row) => row.key.slice(provider.length + 1));
      const known = curatedRowsForProvider(provider);
      const access = resolveImageGenAccess(provider) ?? { ok: false as const, reason: "not-connected" as const };
      const fallback = generationDefaults.get(provider) ?? rows[0];
      const base: PurposeProvider = {
        provider,
        rows: rows.map((id) => {
          const row = known.find((candidate) => candidate.id === id);
          return row ? { ...chatRow(row), id } : { id, name: id };
        }),
        ...(fallback ? { default: fallback } : {}),
        usable: access.ok,
        ...(access.ok ? {} : { reason: access.reason }),
        ...accountsKind(provider, "image-generation"),
      };
      return withCurrent(
        "image-generation",
        base,
        imageGenerationChoice?.provider === provider ? imageGenerationChoice.id : undefined,
      );
    }),
  };
  imageGeneration.lists = purposeLists(
    "image-generation",
    imageGenerationOrder,
    imageGeneration.providers,
    undefined,
    rowBillingFor("image-generation"),
  );

  // Voice: the providers a live call uses. A call, audio_say and spoken
  // replies take the key from the connection (voice/connection.ts), on an
  // API-key account, so the seam's answer is the list's.
  // The Spoken replies list (kind resolver), which spoken replies, narration and audio_say choose by: a row is a
  // speech provider, the free Microsoft voice included. The model each speaks with stays on the provider (the
  // per-provider picks below), so the list's rows carry no model rows of their own.
  const speechRegistered = deps.speechProviders?.() ?? listSpeechProviders();
  const speechOrder =
    deps.speechOrder?.(cfg, speechRegistered) ??
    speechKindOrder({
      cfg,
      config: resolveTtsConfig(cfg),
      providers: speechRegistered,
      ...(deps.kindSources ? { sources: deps.kindSources("spoken-replies") } : {}),
      blockOf: (provider) => {
        if (provider.connection) {
          const answer = deps.connectionAccess(provider.connection);
          return answer.usable ? undefined : answer.reason;
        }
        return (provider.isConfigured?.({ cfg, config: resolveTtsConfig(cfg) }) ?? true) ? undefined : "switched-off";
      },
    });
  const speechListStates = [...speechOrder.routable, ...speechOrder.notRoutable];
  const speechListProviders: PurposeProvider[] = speechRegistered.map((plugin): PurposeProvider => {
    const key = speechRowKey(plugin);
    const provider = speechRowProvider(plugin);
    const kept = speechListStates.find((state) => state.row.key === key)?.kept;
    const reason = kept?.drop === "provider_unavailable" ? (kept.detail as PurposeUnusableReason) : undefined;
    return {
      provider,
      ...(provider !== key ? { settingId: key } : {}),
      label: speechProviderName(plugin),
      rows: [],
      usable: reason === undefined,
      ...(reason ? { reason } : {}),
      // A voice that needs no key has no account, so no kind.
      ...(plugin.connection ? apiKeyKind(plugin.connection) : {}),
    };
  });

  const voiceAnswer = (purpose: VoicePurpose): PurposeAnswer => ({
    providers: deps
      .voiceProviders(purpose)
      .map((provider) => entry(purpose, provider, deps.connectionAccess(provider), apiKeyKind(provider)))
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

  // Embedding: the Embedding Models lists (kind resolver). A row is a model on one of the embedding adapters, named as
  // the adapter names it (`gemini`). The first row the operator placed is the saved choice; the first candidate is the
  // model a new index is built on. An index that exists stays on its model, and is paused while that model is
  // turned off or ignored (embeddings/binding.ts).
  const embeddingOrder =
    deps.embeddingOrder?.(cfg) ??
    embeddingKindOrder({
      cfg,
      adapters: deps.embeddingAdapters().map((id) => ({ id, provider: embeddingCatalogueProvider(id) })),
      ...(deps.kindSources ? { sources: deps.kindSources("embedding") } : {}),
      blockOf: (provider) => {
        const access = deps.connectionAccess(provider);
        return access.usable ? undefined : access.reason;
      },
    });
  const embeddingChoice = splitRef(embeddingOrder.placedFirst?.key);
  const embeddingProviders = deps.embeddingAdapters().flatMap((adapterId) => {
    const provider = embeddingCatalogueProvider(adapterId);
    const base = entry("embedding", provider, deps.connectionAccess(provider), {
      ...(adapterId === provider ? {} : { settingId: adapterId }),
      ...accountsKind(provider, "embedding"),
    });
    return base.rows.length > 0
      ? [withCurrent("embedding", base, embeddingChoice?.provider === adapterId ? embeddingChoice.id : undefined)]
      : [];
  });
  // A model the operator wrote by hand (Ollama, a custom connection) has no catalogue rows: it is a
  // provider with the one row it was placed as.
  const handWritten = [...embeddingOrder.routable, ...embeddingOrder.notRoutable, ...embeddingOrder.off]
    .map((state) => state.row)
    .filter((row) => !embeddingProviders.some((entry) => entry.provider === row.provider))
    .map((row): PurposeProvider => {
      const model = row.key.slice(row.key.indexOf("/") + 1);
      return {
        provider: row.provider,
        label: row.provider,
        rows: [{ id: model, name: model }],
        ...(deps.isSwitchedOff(row.provider) ? { usable: false, reason: "switched-off" as const } : { usable: true }),
      };
    });
  const embedding: PurposeAnswer = { providers: [...embeddingProviders, ...handWritten] };
  const meaningIndex = deps.meaningIndex?.();
  embedding.lists = markMeaningIndex(
    purposeLists("embedding", embeddingOrder, embedding.providers, undefined, rowBillingFor("embedding")),
    meaningIndex ? embeddingRowKeys(meaningIndex) : [],
  );

  // Realtime, a call's own list of speech-to-speech models in order (voice routing plan, section 02).
  const callConnected = deps.voiceProviders().filter((provider) => deps.connectionAccess(provider).usable);
  const realtimeOrder = realtimeKindOrder({
    cfg,
    connected: callConnected,
    // A provider's realtime rows join the list only when the connected voice-bot runs them (realtime-xai-v1).
    supports: voiceBotSupports,
    ...(deps.kindSources ? { sources: deps.kindSources("realtime") } : {}),
  });
  // Listening on calls, what a chained call listens with (voice/call-listening-kind.ts), on the Transcription tab.
  const callListeningOrder = callListeningKindOrder({
    cfg,
    connected: callConnected,
    ...(deps.kindSources
      ? { sources: deps.kindSources("call-listening"), callSources: deps.kindSources("live-voice") }
      : {}),
  });
  const withLists = (answer: PurposeAnswer, kind: ListedKind, order: KindOrder): PurposeAnswer => ({
    ...answer,
    lists: purposeLists(kind, order, answer.providers, voiceCalls, allowAccountsFor(kind)),
  });

  // Live voice: the providers a call for an agent with no voice of its own can start on (voice/live-voice-kind.ts).
  const liveVoiceOrder =
    deps.liveVoiceOrder?.(cfg) ??
    liveVoiceKindOrder({
      ...(deps.kindSources ? { sources: deps.kindSources("live-voice") } : {}),
      connected: deps.voiceProviders().filter((provider) => deps.connectionAccess(provider).usable),
    });
  const liveVoiceProviders = deps.voiceProviders().map((provider): PurposeProvider => {
    const access = deps.connectionAccess(provider);
    return {
      provider,
      label: getKnownProvider(provider)?.displayName ?? provider,
      rows: [],
      usable: access.usable,
      ...(access.usable ? {} : { reason: access.reason }),
      ...apiKeyKind(provider),
    };
  });

  // Reading PDFs: the pdf tool's list (agents/tools/pdf-kind.ts), on chat's own dispatch, so a sign-in serves it and
  // the provider's switch holds, as for describing images.
  const pdfOrder =
    deps.pdfReadingOrder?.(cfg) ??
    pdfReadingKindOrder({
      cfg,
      ...(deps.kindSources ? { sources: deps.kindSources("pdf-reading") } : {}),
      blockOf: (provider) =>
        deps.isSwitchedOff(provider) ? "switched-off" : deps.hasProviderAuth(provider) ? undefined : "not-connected",
    });
  const pdfProviders = [
    ...new Set([...pdfOrder.routable, ...pdfOrder.notRoutable, ...pdfOrder.off].map((state) => state.row.provider)),
  ].map((provider): PurposeProvider => {
    const usable = deps.isSwitchedOff(provider)
      ? { usable: false, reason: "switched-off" as const }
      : accountFor(provider);
    return {
      provider,
      rows: curatedRowsForProvider(provider).map(chatRow),
      ...usable,
      ...accountsKind(provider, "pdf-reading"),
    };
  });

  // Web search: every search provider, each on its provider's connection (plan
  // one-provider-connection, phase 4), so it is usable exactly when the provider
  // access seam says that connection serves; those that run a model carry the
  // catalogue's row. A keyless provider (DuckDuckGo) has no account, so no kind.
  const search = cfg.tools?.web?.search as Record<string, unknown> | undefined;
  const searchPlugins = deps.webSearchProviders(cfg);
  const searchOrder =
    deps.webSearchOrder?.(cfg, searchPlugins) ??
    webSearchCandidates({ config: cfg, providers: sortWebSearchProvidersForAutoDetect(searchPlugins) }).order;
  // The first search provider the operator placed: what the one-pick setting was.
  const configuredSearch = searchOrder.placedFirst?.key ?? "";
  const webSearch: PurposeAnswer = {
    providers: searchPlugins.map((plugin) => {
      const connection = plugin.connection;
      const usable = connection ? deps.connectionAccess(connection) : { usable: true };
      const kind = connection ? accountsKind(connection, "web-search") : {};
      if (!connection || curatedDefaultFor(connection, "web-search") === undefined) {
        // Named by the provider whose connection it runs on (`moonshot` for Kimi, whose
        // search id is also the Kimi Code provider's), with its search id as the setting.
        const settingId = connection && plugin.id !== connection ? { settingId: plugin.id } : {};
        return { provider: connection ?? plugin.id, label: plugin.label, rows: [], ...settingId, ...usable, ...kind };
      }
      const base = entry("web-search", connection, usable, {
        ...(plugin.id === connection ? {} : { settingId: plugin.id }),
        ...(isPlayerOneTrialProvider(connection) ? { label: plugin.label } : {}),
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
  const active = searchOrder.candidates[0]?.key;
  if (active) {
    webSearch.active = active;
  }
  webSearch.lists = purposeLists("web-search", searchOrder, webSearch.providers);

  // Judgement: the providers the judge has an adapter for, usable by the judge's own rule
  // (connected, not switched off, an account that can serve), and the Decision Models
  // lists (agents/routing/kind-resolver.ts): the first row the operator placed is the saved choice.
  const judgementOrder = deps.judgementOrder?.(cfg) ?? judgementKindOrder(judgeProductionDeps({ cfg }));
  const judgementChoice = splitRef(judgementOrder.placedFirst?.key);
  const judgement: PurposeAnswer = {
    providers: inCatalogueOrder(deps.judgementProviders())
      .map((provider) =>
        entry(
          "judgement",
          provider,
          // The judge takes its key through the provider access seam, so the page answers as the seam does.
          deps.connectionAccess(provider),
          accountsKind(provider, "judgement"),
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
  judgement.lists = purposeLists(
    "judgement",
    judgementOrder,
    judgement.providers,
    undefined,
    rowBillingFor("judgement"),
  );

  return {
    revision: curatedCatalogueRevision(),
    purposes: {
      "image-generation": imageGeneration,
      "image-description": imageDescription,
      "video-description": videoDescription,
      "web-search": webSearch,
      "audio-description": audioDescription,
      transcription,
      // Listening on calls (voice/call-listening-kind.ts): the streaming transcribers a chained call listens with.
      "realtime-transcription": withLists(voiceAnswer("realtime-transcription"), "call-listening", callListeningOrder),
      speech: {
        ...voiceAnswer("speech"),
        lists: purposeLists("spoken-replies", speechOrder, speechListProviders, voiceCalls),
      },
      narration: voiceAnswer("narration"),
      // Realtime (voice/realtime-kind.ts): the speech-to-speech models a realtime call runs on.
      "realtime-voice": withLists(voiceAnswer("realtime-voice"), "realtime", realtimeOrder),
      embedding,
      judgement,
    },
    liveVoice: { lists: purposeLists("live-voice", liveVoiceOrder, liveVoiceProviders, voiceCalls) },
    ...(cfg.agents?.defaults?.callMode ? { callMode: cfg.agents.defaults.callMode } : {}),
    pdfReading: {
      lists: purposeLists("pdf-reading", pdfOrder, pdfProviders, undefined, rowBillingFor("pdf-reading")),
    },
    ...autoAnswer(deps),
  };
}

/** Whether Auto has anything to choose, or nothing when the stores cannot say: the run path asks again anyway. */
function autoAnswer(deps: ModelPurposesDeps): Pick<ModelPurposesPayload, "auto"> {
  if (!deps.autoHasRoutableChoice) {
    return {};
  }
  try {
    return { auto: { routable: deps.autoHasRoutableChoice(deps.cfg) } };
  } catch {
    return {};
  }
}

export const modelPurposesHandlers: GatewayRequestHandlers = {
  "models.purposes": ({ params, respond, client }) => {
    try {
      // An agent's tool names its chat and run (`callerSessionKey`, `callerRunId`; only an owner connection may).
      const poolId = params?.callerSessionKey
        ? resolveCallerTurnUseContext({
            client,
            callerSessionKey: params.callerSessionKey,
            callerRunId: params.callerRunId,
          }).poolId
        : undefined;
      if (poolId && isHardPoolFenceId(poolId)) {
        respond(true, modelPurposesPayloadForPool(poolId));
        return;
      }
      // `modelPurposesPayload()` opens a read scope on cache misses and serves
      // same-revision multi-tab requests from its installation-wide cache.
      respond(true, modelPurposesPayload());
    } catch (error) {
      respond(false, undefined, {
        code: "models_purposes_error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  },
};
