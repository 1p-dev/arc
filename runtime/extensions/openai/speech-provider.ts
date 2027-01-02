import type { SpeechProviderPlugin } from "player-one/plugin-sdk/core";
import { openaiTTS, openaiTtsModels, openaiTtsVoices } from "player-one/plugin-sdk/speech";

/** OpenAI's API root, where no connection endpoint is given. */
const OPENAI_API_ROOT = "https://api.openai.com/v1";

/**
 * OpenAI's speech for spoken replies, Talk and the telephony plugin. It speaks
 * on OpenAI's connection (Admin → Accounts): the core hands each call its
 * key and endpoint (`connection`), and nothing else is read, neither a key in
 * the speech settings nor one in the environment (plan one-provider-connection,
 * phase 6).
 */
function requireConnection(
  connection: { apiKey: string; baseUrl?: string; wireModelId?: string; fetch?: typeof fetch } | undefined,
) {
  if (!connection?.apiKey) {
    throw new Error("OpenAI is not connected. Connect OpenAI on the Accounts page (Admin → Accounts & Pools).");
  }
  const baseUrl = (connection.baseUrl?.trim() || OPENAI_API_ROOT).replace(/\/+$/, "");
  return {
    apiKey: connection.apiKey, // secret-scan-ok: the connection's key passed on, no literal
    baseUrl,
    ...(connection.wireModelId ? { wireModelId: connection.wireModelId } : {}),
    ...(connection.fetch ? { fetch: connection.fetch } : {}),
  };
}

export function buildOpenAISpeechProvider(): SpeechProviderPlugin {
  return {
    id: "openai",
    label: "OpenAI",
    connection: "openai",
    // The model catalogue's OpenAI speech rows, read when asked.
    get models() {
      return openaiTtsModels();
    },
    get voices() {
      return openaiTtsVoices();
    },
    listVoices: async () => openaiTtsVoices().map((voice) => ({ id: voice, name: voice })),
    synthesize: async (req) => {
      const { apiKey, baseUrl, wireModelId, fetch: fetchFn } = requireConnection(req.connection);
      const responseFormat = req.target === "voice-note" ? "opus" : "mp3";
      const audioBuffer = await openaiTTS({
        text: req.text,
        apiKey,
        baseUrl,
        model: wireModelId ?? req.overrides?.openai?.model ?? req.config.openai.model,
        voice: req.overrides?.openai?.voice ?? req.config.openai.voice,
        speed: req.overrides?.openai?.speed ?? req.config.openai.speed,
        instructions: req.config.openai.instructions,
        responseFormat,
        timeoutMs: req.config.timeoutMs,
        ...(fetchFn ? { fetchFn } : {}),
      });
      const wav =
        audioBuffer.byteLength >= 12 &&
        audioBuffer.toString("ascii", 0, 4) === "RIFF" &&
        audioBuffer.toString("ascii", 8, 12) === "WAVE";
      return {
        audioBuffer,
        outputFormat: wav ? "wav" : responseFormat,
        fileExtension: wav ? ".wav" : responseFormat === "opus" ? ".opus" : ".mp3",
        voiceCompatible: !wav && req.target === "voice-note",
      };
    },
    synthesizeTelephony: async (req) => {
      const { apiKey, baseUrl, wireModelId, fetch: fetchFn } = requireConnection(req.connection);
      const outputFormat = "pcm";
      const sampleRate = 24_000;
      const audioBuffer = await openaiTTS({
        text: req.text,
        apiKey,
        baseUrl,
        model: wireModelId ?? req.config.openai.model,
        voice: req.config.openai.voice,
        speed: req.config.openai.speed,
        instructions: req.config.openai.instructions,
        responseFormat: outputFormat,
        timeoutMs: req.config.timeoutMs,
        ...(fetchFn ? { fetchFn } : {}),
      });
      return { audioBuffer, outputFormat, sampleRate };
    },
  };
}
