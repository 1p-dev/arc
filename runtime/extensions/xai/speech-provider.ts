import type { SpeechProviderPlugin } from "player-one/plugin-sdk/core";
import { curatedKindModels } from "player-one/plugin-sdk/curated-models";

/** xAI's API root, where the connection names no endpoint of its own. */
const XAI_API_ROOT = "https://api.x.ai";
/** xAI's default voice: "eve is the default" (docs.x.ai, text-to-speech). */
export const XAI_DEFAULT_VOICE = "eve";

/**
 * xAI's Grok text-to-speech for spoken replies (mai live check, 2026-11-16: an agent whose own voice is xAI's spoke on
 * calls but not in a spoken reply, since no speech provider spoke xAI). `POST /v1/tts` takes the text, the voice id and
 * a language, which is required (a BCP-47 code or `auto`), and no model: `grok-tts` is xAI's only speech model
 * (catalogue `xai.jsonc`, read 2026-09-24). It answers mp3 by default; xAI offers no Opus, so a reply is sent as an
 * audio file, not a voice bubble.
 *
 * It speaks on xAI's connection (Admin → Accounts), handed to each call as `connection`, and nothing else: no key in
 * the speech settings or the environment. A failure says only the status, since xAI's own message can name the key.
 * The voice is the agent's own (`withReplyVoice` lays it over `config.xai.voiceId`), else the default.
 */
function requireConnection(connection: { apiKey: string; baseUrl?: string } | undefined) {
  if (!connection?.apiKey) {
    throw new Error("xAI is not connected. Connect xAI on the Accounts page (Admin → Accounts & Pools).");
  }
  // The account's endpoint may carry the chat API's `/v1`; the speech path adds its own.
  const root = (connection.baseUrl?.trim() || XAI_API_ROOT).replace(/\/+$/, "").replace(/\/v1$/, "");
  return { apiKey: connection.apiKey, root }; // secret-scan-ok: the connection's key passed on, no literal
}

/** The voices xAI's speech row lists (one roster for speech and calls). */
function xaiVoices(): string[] {
  return [...new Set(curatedKindModels("speech", "xai").flatMap((row) => row.voices ?? []))];
}

export function buildXaiSpeechProvider(): SpeechProviderPlugin {
  return {
    id: "xai",
    label: "xAI",
    connection: "xai",
    get models() {
      return curatedKindModels("speech", "xai").map((row) => row.id);
    },
    get voices() {
      return xaiVoices();
    },
    listVoices: async () => xaiVoices().map((voice) => ({ id: voice, name: voice })),
    synthesize: async (req) => {
      const { apiKey, root } = requireConnection(req.connection);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), req.config.timeoutMs);
      try {
        const response = await fetch(`${root}/v1/tts`, {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            text: req.text,
            voice_id: req.config.xai?.voiceId || XAI_DEFAULT_VOICE,
            language: req.config.xai?.language || "auto",
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`xAI TTS API error (${response.status})`);
        }
        return {
          audioBuffer: Buffer.from(await response.arrayBuffer()),
          outputFormat: "mp3",
          fileExtension: ".mp3",
          voiceCompatible: false,
        };
      } finally {
        clearTimeout(timeout);
      }
    },
  };
}
