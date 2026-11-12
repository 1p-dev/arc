import { loadAuthProfileStore } from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import { resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { providerAccessStatus } from "../agents/providers/provider-access.js";
import { resolveProviderConnectivity } from "../agents/routing/router.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { curatedDefaultsFor } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { voiceKeyProviders } from "../voice/transcription-key.js";
import { buildMediaUnderstandingRegistry, normalizeMediaProviderId } from "./provider-registry.js";
import { RECORDING_TRANSCRIBER_REFUSAL } from "./recording-transcription-messages.js";
import { resolveModelEntries } from "./resolve.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * Who transcribes a voice recording sent in the web chat (the recorder's
 * clips, and audio in a chat's workspace), and in what order when one fails:
 * one owner for the paths that transcribe them.
 *
 * 1. The operator's choice: the first provider entry in the audio models
 *    (`tools.media.audio.models`, which Admin > Voice Models' Files list writes), with
 *    its model when it names one. The choice is honoured only while that
 *    provider holds a credential (an operator account, the platform's managed
 *    key, or a voice key it transcribes on); a choice that names a provider
 *    with no key is skipped, so the chain goes on to the platform's
 *    transcriber. Before v0.3.259 the platform's Groq key sat in the store
 *    as a `groq` account, and the Files list wrote `groq` as the choice; the
 *    upgrade that linked the key to Player One Provider left that choice naming a
 *    provider with no key, and every voice note failed with "No API key
 *    found for provider groq" (local-ai #2).
 * 2. The platform's own transcriber: the provider holding a managed
 *    infrastructure credential (the vault's managed-credential marker), which
 *    is Player One Provider (`player-one-voice`, canon/player-one-voice.ts). With no choice it
 *    is the default, ahead of the operator's own providers (operator,
 *    2026-09-26: the platform's transcriber is the default).
 * 3. The operator's connected providers, in the operator's own provider order
 *    (the Model Router's, as a bare model id is read), then in the order the
 *    providers are connected. A provider whose transcriber runs on its voice
 *    key (`transcribesOnVoiceKey`: ElevenLabs) is connected when it holds one
 *    (voice/transcription-key.ts).
 * With none of them, the caller refuses with `RECORDING_TRANSCRIBER_REFUSAL`
 * (recording-transcription-messages.ts).
 *
 * The chain is walked by `transcribeWithRecordingChain`: the next provider is
 * tried only when one fails on billing or quota (an exhausted account), never
 * for another failure, which the operator should see rather than have hidden.
 * Every provider in the chain gets the same language hint.
 *
 * Steps 2 and 3 take only a provider that has the model catalogue's
 * `transcription` default and a transcriber here.
 *
 * The model is left to the media runner when the choice names none: it sends
 * the provider's catalogue default, read when the clip is transcribed.
 */

export type RecordingTranscriber = { provider: string; model?: string };

export type RecordingTranscriberDeps = {
  mediaProviders: () => MediaUnderstandingProvider[];
  /** Providers holding a managed infrastructure credential. */
  managedProviders: () => string[];
  connectedProviders: (cfg: PlayerOneConfig) => string[];
  providerOrder: () => string[];
  /** Providers holding a voice key. Absent: none. */
  voiceKeyProviders?: () => string[];
};

/** The providers holding a key the platform supplies (Player One Provider, when present). */
export function listManagedInfrastructureProviders(): string[] {
  try {
    return Object.values(loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles)
      .filter((credential) => isManagedInfrastructureCredential(credential))
      .map((credential) => credential.provider);
  } catch {
    // No readable auth store: no platform-supplied key.
    return [];
  }
}

const productionDeps: RecordingTranscriberDeps = {
  mediaProviders: () => [...buildMediaUnderstandingRegistry().values()],
  managedProviders: listManagedInfrastructureProviders,
  // Connected for transcription is the provider access seam's answer, since a
  // transcription call takes its key from the connection and nothing else
  // (provider-connection.ts): a provider with only an environment key, an
  // inline config key or a sign-in is not one.
  connectedProviders: (cfg) =>
    resolveProviderConnectivity(cfg).ids.filter((provider) => providerAccessStatus({ provider, cfg }).ok),
  providerOrder: () => {
    try {
      return readRoutingTable().providerOrder ?? [];
    } catch {
      // No routing store (embedded and test contexts): no operator order.
      return [];
    }
  },
  voiceKeyProviders: () => voiceKeyProviders(),
};

/** The providers that may transcribe a recording, in the order they are tried (see above). */
export function resolveRecordingTranscribers(
  cfg: PlayerOneConfig,
  deps: RecordingTranscriberDeps = productionDeps,
): RecordingTranscriber[] {
  const media = deps.mediaProviders();
  const registry = new Map(media.map((provider) => [provider.id, provider] as const));
  const chain: RecordingTranscriber[] = [];
  const push = (entry: RecordingTranscriber) => {
    const id = normalizeMediaProviderId(entry.provider);
    if (!chain.some((existing) => normalizeMediaProviderId(existing.provider) === id)) {
      chain.push(entry);
    }
  };

  const managed = new Set(deps.managedProviders().map((id) => normalizeMediaProviderId(id)));
  const voiceKeys = new Set((deps.voiceKeyProviders?.() ?? []).map((id) => normalizeMediaProviderId(id)));
  const onVoiceKey = media
    .filter((provider) => provider.transcribesOnVoiceKey && voiceKeys.has(normalizeMediaProviderId(provider.id)))
    .map((provider) => normalizeMediaProviderId(provider.id));
  const connected = [
    ...new Set([...deps.connectedProviders(cfg).map((id) => normalizeMediaProviderId(id)), ...onVoiceKey]),
  ];
  const holdsKey = (provider: string) => managed.has(provider) || connected.includes(provider);

  const chosen = resolveModelEntries({
    cfg,
    capability: "audio",
    config: cfg.tools?.media?.audio,
    providerRegistry: registry,
  }).find((entry) => (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" && entry.provider?.trim());
  if (chosen?.provider && holdsKey(normalizeMediaProviderId(chosen.provider))) {
    const model = chosen.model?.trim();
    push({ provider: chosen.provider.trim(), ...(model ? { model } : {}) });
  }

  const transcribers = new Set(
    media.filter((provider) => typeof provider.transcribeAudio === "function").map((provider) => provider.id),
  );
  const candidates = curatedDefaultsFor("transcription")
    .map((entry) => normalizeMediaProviderId(entry.provider))
    .filter((provider) => transcribers.has(provider));
  const platform = candidates.find((provider) => managed.has(provider));
  if (platform) {
    push({ provider: platform });
  }
  const order = deps.providerOrder().map((id) => normalizeProviderId(id));
  const rank = (provider: string) => {
    const inOrder = order.indexOf(normalizeProviderId(provider));
    return inOrder >= 0 ? inOrder : order.length + connected.indexOf(provider);
  };
  for (const provider of candidates.filter((id) => connected.includes(id)).toSorted((a, b) => rank(a) - rank(b))) {
    push({ provider });
  }
  return chain;
}

/** The first provider a recording goes to, or undefined when nobody can transcribe. */
export function resolveRecordingTranscriber(
  cfg: PlayerOneConfig,
  deps: RecordingTranscriberDeps = productionDeps,
): RecordingTranscriber | undefined {
  return resolveRecordingTranscribers(cfg, deps)[0];
}

/** Does this failure mean the account is exhausted (billing or quota), so the next provider may try? */
export function isExhaustedAccountFailure(error: unknown): boolean {
  const reason = resolveFailoverReasonFromError(error);
  return reason === "billing" || reason === "rate_limit";
}

/**
 * Transcribe through the chain: the first provider, then the next only when
 * the one before failed on billing or quota. Any other failure, and the last
 * provider's failure, is thrown as it came.
 */
export async function transcribeWithRecordingChain<T>(
  chain: readonly RecordingTranscriber[],
  attempt: (transcriber: RecordingTranscriber) => Promise<T>,
  log?: { warn?: (msg: string) => void },
): Promise<T> {
  if (chain.length === 0) {
    throw new Error(RECORDING_TRANSCRIBER_REFUSAL);
  }
  for (let index = 0; ; index += 1) {
    const transcriber = chain[index];
    try {
      return await attempt(transcriber);
    } catch (error) {
      const next = chain[index + 1];
      if (!next || !isExhaustedAccountFailure(error)) {
        throw error;
      }
      log?.warn?.(`audio: ${transcriber.provider} cannot transcribe (billing or quota); trying ${next.provider}`);
    }
  }
}

export { RECORDING_TRANSCRIBER_REFUSAL };
