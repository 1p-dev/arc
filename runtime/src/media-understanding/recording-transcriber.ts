import { loadAuthProfileStore } from "../agents/auth-profiles.js";
import { isManagedInfrastructureCredential } from "../agents/auth-profiles/credential-state.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { resolveProviderConnectivity } from "../agents/routing/router.js";
import { readRoutingTable } from "../agents/routing/store.js";
import { curatedDefaultsFor } from "../catalog/curated-models.js";
import type { EasyConfig } from "../config/config.js";
import { buildMediaUnderstandingRegistry, normalizeMediaProviderId } from "./provider-registry.js";
import { RECORDING_TRANSCRIBER_REFUSAL } from "./recording-transcription-messages.js";
import { resolveModelEntries } from "./resolve.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * Who transcribes a voice recording sent in the web chat (the recorder's
 * clips, and audio in a chat's workspace): one owner for the three paths that
 * transcribe them.
 *
 * 1. The operator's choice: the first provider entry in the audio models
 *    (`tools.media.audio.models`, which Admin > Voice Models' Files list writes), with
 *    its model when it names one.
 * 2. Otherwise the platform's own transcriber: the provider holding a managed
 *    infrastructure credential (the vault's managed-credential marker, a key the
 *    platform supplies for its own services), so an installation transcribes
 *    as it always has until the operator picks.
 * 3. Otherwise the first connected provider, in the operator's own provider
 *    order (the Model Router's, as a bare model id is read), then in the order
 *    the providers are connected.
 * 4. Otherwise nobody, and the caller refuses with `RECORDING_TRANSCRIBER_REFUSAL`
 *    (recording-transcription-messages.ts).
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
  connectedProviders: (cfg: EasyConfig) => string[];
  providerOrder: () => string[];
};

const productionDeps: RecordingTranscriberDeps = {
  mediaProviders: () => [...buildMediaUnderstandingRegistry().values()],
  managedProviders: () => {
    try {
      return Object.values(loadAuthProfileStore({ mode: "canonical-no-external-sync" }).profiles)
        .filter((credential) => isManagedInfrastructureCredential(credential))
        .map((credential) => credential.provider);
    } catch {
      // No readable auth store: no platform-supplied key.
      return [];
    }
  },
  connectedProviders: (cfg) => resolveProviderConnectivity(cfg).ids,
  providerOrder: () => {
    try {
      return readRoutingTable().providerOrder ?? [];
    } catch {
      // No routing store (embedded and test contexts): no operator order.
      return [];
    }
  },
};

export function resolveRecordingTranscriber(
  cfg: EasyConfig,
  deps: RecordingTranscriberDeps = productionDeps,
): RecordingTranscriber | undefined {
  const media = deps.mediaProviders();
  const registry = new Map(media.map((provider) => [provider.id, provider] as const));
  const chosen = resolveModelEntries({
    cfg,
    capability: "audio",
    config: cfg.tools?.media?.audio,
    providerRegistry: registry,
  }).find((entry) => (entry.type ?? (entry.command ? "cli" : "provider")) === "provider" && entry.provider?.trim());
  if (chosen?.provider) {
    const model = chosen.model?.trim();
    return { provider: chosen.provider.trim(), ...(model ? { model } : {}) };
  }

  const transcribers = new Set(
    media.filter((provider) => typeof provider.transcribeAudio === "function").map((provider) => provider.id),
  );
  const candidates = curatedDefaultsFor("transcription")
    .map((entry) => normalizeMediaProviderId(entry.provider))
    .filter((provider) => transcribers.has(provider));
  const managed = new Set(deps.managedProviders().map((id) => normalizeMediaProviderId(id)));
  const platform = candidates.find((provider) => managed.has(provider));
  if (platform) {
    return { provider: platform };
  }
  const connected = deps.connectedProviders(cfg).map((id) => normalizeMediaProviderId(id));
  const order = deps.providerOrder().map((id) => normalizeProviderId(id));
  const rank = (provider: string) => {
    const inOrder = order.indexOf(normalizeProviderId(provider));
    return inOrder >= 0 ? inOrder : order.length + connected.indexOf(provider);
  };
  const reachable = candidates.filter((provider) => connected.includes(provider));
  const [first] = reachable.toSorted((a, b) => rank(a) - rank(b));
  return first ? { provider: first } : undefined;
}

export { RECORDING_TRANSCRIBER_REFUSAL };
