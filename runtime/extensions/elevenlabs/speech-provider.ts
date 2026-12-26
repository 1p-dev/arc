import type { SpeechProviderPlugin } from "player-one/plugin-sdk/core";
import { curatedKindModels } from "player-one/plugin-sdk/curated-models";
import { elevenLabsTTS, type SpeechVoiceOption } from "player-one/plugin-sdk/speech";
import { testElevenLabsAccount } from "./account-test.js";

function normalizeElevenLabsBaseUrl(baseUrl: string | undefined): string {
  const trimmed = baseUrl?.trim();
  return trimmed?.replace(/\/+$/, "") || "https://api.elevenlabs.io";
}

export async function listElevenLabsVoices(params: { apiKey: string; baseUrl?: string }): Promise<SpeechVoiceOption[]> {
  const res = await fetch(`${normalizeElevenLabsBaseUrl(params.baseUrl)}/v1/voices`, {
    headers: {
      "xi-api-key": params.apiKey,
    },
  });
  if (!res.ok) {
    throw new Error(`ElevenLabs voices API error (${res.status})`);
  }
  const json = (await res.json()) as {
    voices?: Array<{
      voice_id?: string;
      name?: string;
      category?: string;
      description?: string;
    }>;
  };
  return Array.isArray(json.voices)
    ? json.voices
        .map((voice) => ({
          id: voice.voice_id?.trim() ?? "",
          name: voice.name?.trim() || undefined,
          category: voice.category?.trim() || undefined,
          description: voice.description?.trim() || undefined,
        }))
        .filter((voice) => voice.id.length > 0)
    : [];
}

/**
 * ElevenLabs' speech for spoken replies, Talk and the telephony plugin. It
 * speaks on ElevenLabs' connection (Admin → Accounts): the core hands each
 * call its key and endpoint (`connection`), and nothing else is read, neither
 * a key in the speech settings nor one in the environment (plan
 * one-provider-connection, phase 6).
 */
function requireConnection(
  connection: { apiKey: string; baseUrl?: string; wireModelId?: string; fetch?: typeof fetch } | undefined,
) {
  if (!connection?.apiKey) {
    throw new Error("ElevenLabs is not connected. Connect ElevenLabs on the Accounts page (Admin → Accounts & Pools).");
  }
  return connection;
}

export function buildElevenLabsSpeechProvider(): SpeechProviderPlugin {
  return {
    id: "elevenlabs",
    label: "ElevenLabs",
    connection: "elevenlabs",
    // The model catalogue's ElevenLabs speech rows, read when asked.
    get models() {
      return curatedKindModels("speech", "elevenlabs").map((row) => row.id);
    },
    listVoices: async (req) => listElevenLabsVoices(requireConnection(req.connection)),
    testAccount: testElevenLabsAccount,
    synthesize: async (req) => {
      const { apiKey, baseUrl, fetch: fetchFn } = requireConnection(req.connection);
      const outputFormat =
        req.overrides?.elevenlabs?.outputFormat ?? (req.target === "voice-note" ? "opus_48000_64" : "mp3_44100_128");
      const audioBuffer = await elevenLabsTTS({
        text: req.text,
        apiKey,
        baseUrl: normalizeElevenLabsBaseUrl(baseUrl),
        voiceId: req.overrides?.elevenlabs?.voiceId ?? req.config.elevenlabs.voiceId,
        modelId: req.overrides?.elevenlabs?.modelId ?? req.config.elevenlabs.modelId,
        outputFormat,
        seed: req.overrides?.elevenlabs?.seed ?? req.config.elevenlabs.seed,
        applyTextNormalization:
          req.overrides?.elevenlabs?.applyTextNormalization ?? req.config.elevenlabs.applyTextNormalization,
        languageCode: req.overrides?.elevenlabs?.languageCode ?? req.config.elevenlabs.languageCode,
        voiceSettings: {
          ...req.config.elevenlabs.voiceSettings,
          ...req.overrides?.elevenlabs?.voiceSettings,
        },
        timeoutMs: req.config.timeoutMs,
        ...(fetchFn ? { fetchFn } : {}),
      });
      return {
        audioBuffer,
        outputFormat,
        fileExtension: req.target === "voice-note" ? ".opus" : ".mp3",
        voiceCompatible: req.target === "voice-note",
      };
    },
    synthesizeTelephony: async (req) => {
      const { apiKey, baseUrl, fetch: fetchFn } = requireConnection(req.connection);
      const outputFormat = "pcm_22050";
      const sampleRate = 22_050;
      const audioBuffer = await elevenLabsTTS({
        text: req.text,
        apiKey,
        baseUrl: normalizeElevenLabsBaseUrl(baseUrl),
        voiceId: req.config.elevenlabs.voiceId,
        modelId: req.config.elevenlabs.modelId,
        outputFormat,
        seed: req.config.elevenlabs.seed,
        applyTextNormalization: req.config.elevenlabs.applyTextNormalization,
        languageCode: req.config.elevenlabs.languageCode,
        voiceSettings: req.config.elevenlabs.voiceSettings,
        timeoutMs: req.config.timeoutMs,
        ...(fetchFn ? { fetchFn } : {}),
      });
      return { audioBuffer, outputFormat, sampleRate };
    },
  };
}
