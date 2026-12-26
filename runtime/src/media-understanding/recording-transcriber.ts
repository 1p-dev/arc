import { loadAuthProfileStore } from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { providerAccessStatus } from "../agents/providers/provider-access.js";
import {
  describeKindPoolRefusal,
  poolRefusesPlatformProvider,
  turnPoolsUnreadable,
} from "../agents/routing/kind-pool-refusal.js";
import type { KindOrder, KindStoredLists } from "../agents/routing/kind-resolver.js";
import { namedPoolProviderOrder, productionKindSources, splitKindKey } from "../agents/routing/kind-sources.js";
import { readRoutingTable } from "../agents/routing/store.js";
import type { TurnContextInput } from "../agents/turn-use-scope.js";
import {
  isPlayerOneVoiceProxyReady,
  PLAYER_ONE_VOICE_PROVIDER_ID,
  resolvePlayerOneVoiceProxyConfig,
} from "../canon/player-one-voice.js";
import { isPersistentProviderAuthReason, ROTATE_WORTHY_REASONS } from "../canon/reason-policy.js";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultAudioModelFor } from "./defaults.js";
import { isMediaUnderstandingSkipError } from "./errors.js";
import { mediaKindOrder } from "./media-kind.js";
import { buildMediaUnderstandingRegistry, normalizeMediaProviderId } from "./provider-registry.js";
import {
  RECORDING_TRANSCRIBER_REFUSAL,
  recordingTranscriberPoolRefusal,
  type TranscriptionPoolLack,
} from "./recording-transcription-messages.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * Who transcribes a voice recording sent in the web chat (the recorder's
 * clips, and audio in a chat's workspace), and in what order when one fails:
 * one owner for every path that transcribes recordings, voice notes and
 * attachments.
 *
 * The order is the Voice Models page's Transcription list (routable model lists
 * plan, phase 5): the kind resolver's routable list, in its order, first row
 * that can serve first (media-kind.ts). Nothing here orders providers.
 *
 * - The default order, with nothing placed, is the platform's own transcriber
 *   first, then the operator's connected providers in the operator's provider
 *   order, then the catalogue's. The platform's transcriber is the provider
 *   holding a managed infrastructure credential (the vault's managed-credential
 *   marker), which is Player One Voice (`player-one-voice`,
 *   canon/player-one-voice.ts) (operator, 2026-09-26: the platform's
 *   transcriber is the default).
 * - What the operator placed goes first, in their order. The old pick
 *   (`tools.media.audio.models`) was read into the list once at the upgrade
 *   (gateway/kind-lists-seed.ts). A row on a provider holding no key is passed
 *   over, so a pick that names a provider with no key leaves the chain at the
 *   next row (before v0.3.259 the platform's Groq key sat in the store as a
 *   `groq` account, and an upgrade left a choice naming a provider with no
 *   key: local-ai #2).
 * - A row kept in the Not routable list is never picked, and a model the
 *   operator ignored is off.
 * With none of them, the caller refuses with `RECORDING_TRANSCRIBER_REFUSAL`
 * (recording-transcription-messages.ts).
 *
 * The chain is walked by `transcribeWithRecordingChain`: the next row is
 * tried when one cannot serve on its account (`accountFailureReason`): its
 * connection cannot serve, its key is refused, its plan, project or region
 * does not carry the model, or it is out of billing or quota. Another
 * provider's account may well serve, so one provider's account never blocks
 * the rest (operator, 2026-11-13: on mai Player One Voice's platform key
 * answered 401 and the connected OpenAI and ElevenLabs were never tried). Any
 * other failure (the audio itself, a timeout, an outage, an unreadable answer)
 * is thrown as it came, and so is the last row's, so a chain of one fails
 * with its own plain reason.
 * Every provider in the chain gets the same language hint.
 *
 * The model is left to the media runner when the row is one nobody placed, or
 * the provider's own default: it sends the catalogue default, read when the
 * clip is transcribed.
 */

/**
 * One provider a recording may go to, which the list chose. `allowed`: the operator allowed its row for transcription,
 * so an account kept out of the kind serves it when it cannot bill (Frank, 2026-11-16: allowing a model is not the
 * yes for an account that bills); without it a kept-out account never does.
 */
export type RecordingTranscriber = { provider: string; model?: string; allowed?: true };

export type RecordingTranscriberDeps = {
  mediaProviders: () => MediaUnderstandingProvider[];
  /** Providers holding a managed infrastructure credential. */
  managedProviders: () => string[];
  /** Why a provider cannot transcribe now, as the provider access seam's reason; undefined when it can. */
  blockOf: (provider: string, cfg: PlayerOneConfig, turnContext?: TurnContextInput) => string | undefined;
  providerOrder: () => string[];
  /** What the operator placed in the Transcription lists. Absent: read from the routing store. */
  stored?: () => KindStoredLists;
  /** The models the operator ignored. Absent: read from the routing store. */
  ignored?: () => ReadonlySet<string>;
  /** The credential store an account's place is read from. Absent: the agent's own. */
  authStore?: AuthProfileStore;
  /** The turn the transcription list is read for (T-1207): forwarded to `blockOf` when set. */
  turnContext?: TurnContextInput;
  /**
   * The name of the chat's pool a provider is refused `not-in-pool` in, as the seam sets it (`poolName`, for the turn's
   * own person only), else undefined. Absent: read from the seam.
   */
  poolNameOf?: (provider: string, cfg: PlayerOneConfig, turnContext?: TurnContextInput) => string | undefined;
};

/** The providers the platform supplies (Player One Voice via the model proxy or a synced platform key). */
export function listManagedInfrastructureProviders(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
): string[] {
  const proxy = resolvePlayerOneVoiceProxyConfig(env);
  let stored: string[] = [];
  try {
    stored = Object.values(loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles)
      .filter((credential) => isManagedInfrastructureCredential(credential))
      .map((credential) => credential.provider);
  } catch {
    // No readable auth store: no stored platform-supplied key.
    stored = [];
  }
  if (!proxy.configured) {
    return stored;
  }
  // Proxy mode replaces the synced Groq key for Player One Voice: never advertise
  // a stale stored profile when the proxy setting is invalid or lacks OIDC credentials.
  const providers = stored.filter((provider) => normalizeMediaProviderId(provider) !== PLAYER_ONE_VOICE_PROVIDER_ID);
  if (isPlayerOneVoiceProxyReady(env)) {
    providers.unshift(PLAYER_ONE_VOICE_PROVIDER_ID);
  }
  return providers;
}

/** The production readers: the bundled transcribers, the platform's key, the seam and the routing store. */
export const productionRecordingTranscriberDeps: RecordingTranscriberDeps = {
  mediaProviders: () => [...buildMediaUnderstandingRegistry().values()],
  managedProviders: listManagedInfrastructureProviders,
  // Connected for transcription is the provider access seam's answer, since a
  // transcription call takes its key from the connection and nothing else
  // (provider-connection.ts): a provider with only an environment key, an
  // inline config key or a sign-in is not one. Each transcriber is asked.
  blockOf: (provider, cfg, turnContext) => {
    const status = providerAccessStatus({ provider, cfg, ...(turnContext ? { turnContext } : {}) });
    return status.ok ? undefined : status.reason;
  },
  providerOrder: () => {
    try {
      return readRoutingTable().providerOrder ?? [];
    } catch {
      // No routing store (embedded and test contexts): no operator order.
      return [];
    }
  },
};

/**
 * The Transcription lists as the resolver reads them (media-kind.ts): THE ONE
 * BUILDER of transcription's rows, for the chain, the runner and the Voice
 * Models page (`models.purposes`), so what the page shows is what a call tries.
 */
export function transcriptionKindOrder(
  cfg: PlayerOneConfig,
  deps: RecordingTranscriberDeps = productionRecordingTranscriberDeps,
): KindOrder {
  const media = deps.mediaProviders();
  const registry = new Map(media.map((provider) => [normalizeMediaProviderId(provider.id), provider] as const));
  const production = productionKindSources("transcription");
  const managed = deps.managedProviders().map((id) => normalizeMediaProviderId(id));
  return mediaKindOrder("transcription", {
    cfg,
    registry,
    managedProviders: () => managed,
    sources: {
      stored: deps.stored ?? production.stored,
      // A chat on a named pool tries that pool's providers first.
      providerOrder: () =>
        (namedPoolProviderOrder("transcription", deps.turnContext) ?? deps.providerOrder()).map((id) =>
          normalizeProviderId(id),
        ),
      ignored: deps.ignored ?? production.ignored,
    },
    // A key the connection serves, or the platform's own: a managed provider is never
    // "not-connected", but still unavailable when the chat's pool refuses it (`poolRefusesPlatformProvider`).
    blockOf: (provider) => {
      const reason = deps.blockOf(provider, cfg, deps.turnContext);
      if (managed.includes(provider)) {
        return poolRefusesPlatformProvider(reason, deps.turnContext) ? reason : undefined;
      }
      return reason;
    },
    ...(deps.authStore ? { authStore: deps.authStore } : {}),
    ...(deps.turnContext ? { turnContext: deps.turnContext } : {}),
  });
}

/**
 * Why nothing transcribes, when the reason is the chat's account pool: the Transcription order has no candidate, and a
 * row was passed over because the pool the turn pays from holds none of its provider's accounts (the seam's
 * `not-in-pool`). The pool's name is the seam's own field, set for the turn's own person only (never an outsider), so
 * the refusal names the chat's own pool and no account. Undefined when something transcribes, or when the chain is empty
 * for any other reason. A pool that can't be read, or has transcription switched off, answers with its own sentence
 * (`message`).
 */
export function transcriptionPoolLack(
  cfg: PlayerOneConfig,
  deps: RecordingTranscriberDeps = productionRecordingTranscriberDeps,
): TranscriptionPoolLack | undefined {
  const order = transcriptionKindOrder(cfg, deps);
  if (order.candidates.length > 0) {
    return undefined;
  }
  const unavailable = order.passedOver.filter((entry) => entry.drop === "provider_unavailable");
  const message = describeKindPoolRefusal("transcription", deps.turnContext);
  // The switch is why only when a provider could serve without it, or the pool leaves one's accounts out.
  if (
    message &&
    (turnPoolsUnreadable(deps.turnContext) ||
      unavailable.some((entry) => entry.detail === "not-in-pool") ||
      transcriptionStoppedPastSeam(cfg, deps))
  ) {
    return { message };
  }
  if (unavailable.some((entry) => entry.detail !== "not-in-pool" && entry.detail !== "not-connected")) {
    return undefined;
  }
  const lacking = unavailable.find((entry) => entry.detail === "not-in-pool");
  if (!lacking) {
    return undefined;
  }
  const poolNameOf = deps.poolNameOf ?? seamPoolNameOf;
  const poolName = poolNameOf(lacking.row.provider, cfg, deps.turnContext)?.trim();
  return poolName ? { poolName } : {};
}

/**
 * Whether the Transcription order has no candidate although a routable row's provider can serve the turn: the row was
 * stopped after the seam accepted its provider, as every row is while Default Pool has transcription switched off (the
 * order judges its rows on Default). A caller that finds the turn's pool switched off reads this to know the switch
 * matters: with no provider able to serve, switching it on would transcribe nothing.
 */
export function transcriptionStoppedPastSeam(
  cfg: PlayerOneConfig,
  deps: RecordingTranscriberDeps = productionRecordingTranscriberDeps,
): boolean {
  const order = transcriptionKindOrder(cfg, deps);
  return (
    order.candidates.length === 0 &&
    order.routable.some(
      ({ row, kept }) =>
        kept?.drop === "provider_unavailable" && deps.blockOf(row.provider, cfg, deps.turnContext) === undefined,
    )
  );
}

function seamPoolNameOf(provider: string, cfg: PlayerOneConfig, turnContext?: TurnContextInput): string | undefined {
  const status = providerAccessStatus({ provider, cfg, ...(turnContext ? { turnContext } : {}) });
  return !status.ok && status.reason === "not-in-pool" ? status.poolName : undefined;
}

/**
 * The chain a Transcription order gives, in the order it is tried (see above): its candidates, each with the model a
 * placed row names. Every transcription path asks the voice resolver (`voice/resolver/transcription.ts`), which reads
 * the order with `transcriptionKindOrder` and the chain through this.
 */
export function recordingTranscribersOf(order: KindOrder): RecordingTranscriber[] {
  const placed = new Set(order.routable.filter((state) => state.placed).map((state) => state.row.key));
  const allowed = new Set(
    order.routable.filter((state) => state.decidedBy === "allowed").map((state) => state.row.key),
  );
  return order.candidates.map((row) => {
    const parts = splitKindKey(row.key);
    const onPurpose = allowed.has(row.key) ? { allowed: true as const } : {};
    // A row the operator placed with a model of its own names it. A default row, and a placed row that is the provider's
    // catalogue default (what an old entry that named no model was read as), leave the model to the adapter, which
    // reads the default when the clip is transcribed.
    return parts && placed.has(row.key) && parts.model !== defaultAudioModelFor(parts.provider)
      ? { provider: parts.provider, model: parts.model, ...onPurpose }
      : { provider: row.provider, ...onPurpose };
  });
}

/**
 * Why this failure is the provider's account's, so the next provider may try,
 * or undefined when it is the operator's to see. The connection's reason when
 * the provider access seam said it cannot serve (provider-connection.ts);
 * else the failure's canon reason when that reason is about this provider's
 * account: one the canon rotates off an account for (a refused key, a plan
 * without the model, billing, quota) or skips the provider for (no account
 * can serve), or a model this provider does not serve. Each provider in the
 * chain transcribes with its own model, so a project without access to it
 * (OpenAI's 403 `model_not_found`) or a region gate (xAI's) is this
 * provider's, and the next one's model may serve. Never the clip's own fault
 * (`tooSmall`, a file too large, a 400), a timeout, an outage or an answer
 * nobody could read.
 */
export function accountFailureReason(error: unknown): string | undefined {
  if (isMediaUnderstandingSkipError(error)) {
    return error.reason === "no-connection" ? (error.connectionReason ?? error.reason) : undefined;
  }
  const reason = resolveFailoverReasonFromError(error);
  return reason &&
    (ROTATE_WORTHY_REASONS.has(reason) || isPersistentProviderAuthReason(reason) || reason === "model_not_found")
    ? reason
    : undefined;
}

/**
 * Transcribe through the chain: the first provider, then the next only when
 * the one before failed on its account (`accountFailureReason`). Any other
 * failure, and the last provider's failure, is thrown as it came.
 */
export async function transcribeWithRecordingChain<T>(
  chain: readonly RecordingTranscriber[],
  attempt: (transcriber: RecordingTranscriber) => Promise<T>,
  log?: { warn?: (msg: string) => void },
): Promise<T> {
  if (chain.length === 0) {
    throw new Error(RECORDING_TRANSCRIBER_REFUSAL);
  }
  // A provider whose account failed is not asked again for another of its rows: the same account would fail again.
  const failed = new Set<string>();
  for (let index = 0; ; index += 1) {
    const transcriber = chain[index];
    try {
      return await attempt(transcriber);
    } catch (error) {
      const reason = accountFailureReason(error);
      if (reason) {
        failed.add(normalizeMediaProviderId(transcriber.provider));
      }
      let nextIndex = index + 1;
      while (chain[nextIndex] && failed.has(normalizeMediaProviderId(chain[nextIndex].provider))) {
        nextIndex += 1;
      }
      const next = chain[nextIndex];
      if (!next || !reason) {
        throw error;
      }
      // Metadata only: the providers and the reason's value, never the audio, a transcript or the provider's message.
      log?.warn?.(`audio: ${transcriber.provider} cannot transcribe (${reason}); trying ${next.provider}`);
      index = nextIndex - 1;
    }
  }
}

export { RECORDING_TRANSCRIBER_REFUSAL, recordingTranscriberPoolRefusal };
