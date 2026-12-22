import type { TurnContextInput } from "../agents/turn-use-scope.js";
/**
 * The voices a voice provider offers, for the Voice pages and `voice_setup
 * list_voices`: OpenAI's built-in voices from the model catalogue, and an
 * ElevenLabs account's own and shared voices, read on ElevenLabs' connection
 * (voice/connection.ts; plan one-provider-connection, phase 6).
 */
import { realtimeVoiceDetailsFor, realtimeVoicesFor, VOICE_CALL_PROVIDERS } from "../canon/voice-speech-models.js";
import { resolveVoiceConnection, voiceConnectionStatus, VoiceConnectionError } from "./connection.js";
import { ELEVENLABS_DEFAULT_BASE_URL } from "./elevenlabs-api.js";

export type VoiceProviderVoiceRecord = {
  voiceId: string;
  name: string;
  category?: string;
  previewUrl?: string;
  accent?: string;
  gender?: string;
  age?: string;
  description?: string;
  useCase?: string;
};

type ElevenLabsVoiceEntry = {
  voice_id?: string;
  name?: string;
  category?: string;
  preview_url?: string | null;
  labels?: Record<string, string | undefined>;
  description?: string;
};

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** A provider a live call can use (the canon's list), or a plain error naming the choice. */
export function normaliseVoiceProvider(value: unknown): string {
  const provider = cleanString(value)?.toLowerCase() ?? "";
  if (!provider) {
    throw new Error("A voice provider is required.");
  }
  if (!VOICE_CALL_PROVIDERS.includes(provider)) {
    throw new Error(`Unsupported voice provider '${provider}'. Use ${VOICE_CALL_PROVIDERS.join(" or ")}.`);
  }
  return provider;
}

async function fetchElevenLabsVoices(
  url: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<ElevenLabsVoiceEntry[]> {
  const response = await fetch(url, {
    method: "GET",
    headers: { "xi-api-key": apiKey, Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    let message = `Failed to load ElevenLabs voices (${response.status} ${response.statusText})`;
    try {
      const payload = (await response.json()) as { detail?: { message?: string }; message?: string };
      message = payload.detail?.message ?? payload.message ?? message;
    } catch {
      // Ignore non-JSON failures.
    }
    throw new Error(message);
  }
  const payload = (await response.json()) as { voices?: ElevenLabsVoiceEntry[] };
  return payload.voices ?? [];
}

function mapVoiceEntries(entries: ElevenLabsVoiceEntry[], categoryOverride?: string): VoiceProviderVoiceRecord[] {
  return entries
    .map((voice) => ({
      voiceId: cleanString(voice.voice_id) ?? "",
      name: cleanString(voice.name) ?? "",
      category: categoryOverride ?? cleanString(voice.category),
      previewUrl: cleanString(voice.preview_url ?? undefined),
      accent: cleanString(voice.labels?.accent),
      gender: cleanString(voice.labels?.gender),
      age: cleanString(voice.labels?.age),
      description: cleanString(voice.labels?.description ?? voice.description),
      useCase: cleanString(voice.labels?.use_case),
    }))
    .filter((voice) => voice.voiceId && voice.name);
}

/**
 * A provider's built-in live-call voices (the model catalogue's, not the
 * account's), each with what the provider states about it: gender, accent,
 * description and use cases, only where the catalogue carries them.
 */
export function builtInVoiceRecords(provider: string): VoiceProviderVoiceRecord[] {
  const details = realtimeVoiceDetailsFor(provider) ?? {};
  return (realtimeVoicesFor(provider) ?? []).map((voiceId) => {
    const detail = details[voiceId];
    return {
      voiceId,
      name: voiceId[0].toUpperCase() + voiceId.slice(1),
      category: "built-in",
      ...(detail?.gender ? { gender: detail.gender } : {}),
      ...(detail?.accent ? { accent: detail.accent } : {}),
      ...(detail?.description ? { description: detail.description } : {}),
      ...(detail?.useCases?.length ? { useCase: detail.useCases.join(", ") } : {}),
    };
  });
}

/**
 * The voices `provider` offers on its connection. OpenAI's are the catalogue's
 * built-in voices, listed once OpenAI's connection can serve; ElevenLabs' are
 * the account's own voices, then the shared library's, read with its key.
 * Throws a `VoiceConnectionError` when the provider's connection cannot serve.
 */
export async function listProviderVoices(input: {
  provider?: unknown;
  /** The turn the list is read for (T-1207): the Voice pages pass their connection's; a tool in a run, its run's. */
  turnContext?: TurnContextInput;
}): Promise<VoiceProviderVoiceRecord[]> {
  const provider = normaliseVoiceProvider(input.provider);
  const turn = input.turnContext ? { turnContext: input.turnContext } : {};
  if (provider !== "elevenlabs") {
    const status = voiceConnectionStatus(provider, turn);
    if (!status.connected) {
      throw new VoiceConnectionError(status.provider, status.reason, status.message, undefined, status.poolName);
    }
    return builtInVoiceRecords(provider);
  }

  const connection = await resolveVoiceConnection(provider, turn);
  const base = (connection.baseUrl ?? ELEVENLABS_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    // The account's own voices and the shared library's, in parallel.
    const [ownEntries, sharedEntries] = await Promise.all([
      fetchElevenLabsVoices(`${base}/v1/voices`, connection.apiKey, controller.signal),
      fetchElevenLabsVoices(`${base}/v1/shared-voices?page_size=100`, connection.apiKey, controller.signal).catch(
        () => [] as ElevenLabsVoiceEntry[],
      ),
    ]);
    const voices = mapVoiceEntries(ownEntries);
    // The account's own voice wins over a shared one with the same id.
    const seen = new Set(voices.map((voice) => voice.voiceId));
    for (const shared of mapVoiceEntries(sharedEntries, "shared")) {
      if (!seen.has(shared.voiceId)) {
        seen.add(shared.voiceId);
        voices.push(shared);
      }
    }
    return voices.toSorted((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Timed out while loading provider voices.", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
