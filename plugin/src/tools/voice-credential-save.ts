/**
 * Tool: voice_setup
 *
 * Save voice API keys, list voices, set per-agent voice config.
 */

import {
  upsertVoiceCredential,
  listVoiceCredentials,
  listProviderVoices,
  validateVoiceCredential,
} from "../voice-credentials.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../voice-config.js";
import { vaultResolve } from "../vault.js";

type VoiceProviderDefaults = {
  sttModel: string;
  ttsModel: string;
  ttsVoiceId?: string;
  ttsVoiceName?: string;
};

const PROVIDER_DEFAULTS: Record<"elevenlabs" | "openai", VoiceProviderDefaults> = {
  elevenlabs: {
    sttModel: "scribe_v2_realtime",
    ttsModel: "eleven_flash_v2_5",
  },
  openai: {
    sttModel: "gpt-4o-mini-transcribe",
    ttsModel: "gpt-4o-mini-tts",
    ttsVoiceId: "alloy",
    ttsVoiceName: "Alloy",
  },
} as const;

const OPENAI_VOICE_IDS = new Set([
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
  "marin",
  "cedar",
]);

const VoiceSetupInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["save_credential", "list_voices", "set_voice", "get_config"],
      description: "save_credential | list_voices | set_voice | get_config",
    },
    provider: { type: "string", enum: ["elevenlabs", "openai"] },
    apiKey: {
      type: "string",
      description: "Provider API key or the vault: reference returned by a user_prompt secret field (save_credential).",
    },
    agentId: { type: "string", description: "Agent ID. Required for set_voice. Defaults to main for get_config." },
    ttsVoiceId: { type: "string" },
    ttsVoiceName: { type: "string" },
    ttsModel: { type: "string" },
    ttsInstructions: { type: "string" },
    ttsSpeed: { type: "number", description: "TTS speed (0.7-1.2). set_voice only." },
  },
} as const;

function ok(data: Record<string, unknown>) {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function fail(code: string, message: string) {
  return { content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
}

export function createVoiceCredentialSaveTool() {
  return {
    name: "voice_setup",
    label: "Voice Setup",
    description: "Save voice API keys, list provider voices, set per-agent voice defaults.",
    parameters: VoiceSetupInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as string;
      try {
        switch (action) {
          case "save_credential": {
            const provider = params.provider as string;
            const apiKeyInput = typeof params.apiKey === "string" ? params.apiKey.trim() : "";
            if (!provider || !apiKeyInput) return fail("missing_params", "provider and apiKey required");
      const apiKey = apiKeyInput.startsWith("vault:") ? vaultResolve(apiKeyInput) : apiKeyInput; // secret-scan-ok: resolves runtime input
            if (!apiKey) {
              return fail(
                "expired_secret",
                "The secure API key entry expired. Ask the user to enter the key again with user_prompt type:secret, then retry save_credential with the new vault reference.",
              );
            }
            await validateVoiceCredential({ provider, apiKey });
            const r = await upsertVoiceCredential({ provider, apiKey });
            return ok({
              credentialId: r.credentialId,
              provider: r.provider,
              preview: r.preview,
              validated: true,
            });
          }

          case "list_voices": {
            const provider = (params.provider as string) || "elevenlabs";
            const creds = listVoiceCredentials();
            const cred = creds.find((c) => c.provider === provider);
            if (!cred) return fail("no_credential", `No ${provider} credential. Save one first.`);
            const voices = await listProviderVoices({ provider, credentialId: cred.credentialId });
            return ok({
              voices: voices.map((v) => ({ id: v.voiceId, name: v.name, category: v.category })),
            });
          }

          case "set_voice": {
            const agentId = params.agentId as string;
            if (!agentId) return fail("missing_params", "agentId is required for set_voice");
            const provider = typeof params.provider === "string" ? params.provider.trim().toLowerCase() : "";
            const changesVoice = Boolean(params.ttsVoiceId || params.ttsVoiceName || params.ttsModel);
            if (changesVoice && !provider) {
              return fail(
                "missing_params",
                "provider is required when setting a voice or TTS model. Use 'elevenlabs' or 'openai'.",
              );
            }
            const defaults = provider
              ? PROVIDER_DEFAULTS[provider as keyof typeof PROVIDER_DEFAULTS]
              : undefined;
            if (provider && !defaults) {
              return fail("invalid_provider", "provider must be 'elevenlabs' or 'openai'");
            }
            if (provider && !listVoiceCredentials().some((credential) => credential.provider === provider)) {
              return fail(
                "no_credential",
                `No ${provider} credential is connected. Save and validate that provider's API key first.`,
              );
            }
            const rawVoiceId = typeof params.ttsVoiceId === "string"
              ? params.ttsVoiceId.trim()
              : "";
            // OpenAI's built-in IDs are lowercase names. ElevenLabs IDs are
            // opaque and case-sensitive, so never normalise those values.
            const voiceId = provider === "openai" ? rawVoiceId.toLowerCase() : rawVoiceId;
            if (provider === "openai" && voiceId && !OPENAI_VOICE_IDS.has(voiceId)) {
              return fail(
                "invalid_voice",
                `Unknown OpenAI voice '${voiceId}'. Run list_voices for openai and choose one of the returned IDs.`,
              );
            }
            if (provider === "elevenlabs" && !voiceId) {
              return fail(
                "missing_params",
                "ttsVoiceId is required for ElevenLabs. Run list_voices and choose one of the returned IDs.",
              );
            }
            const config = setAgentVoiceConfig(agentId, {
              sttProvider: provider || undefined,
              sttModel: defaults?.sttModel,
              ttsProvider: provider || undefined,
              ttsVoiceId: voiceId || defaults?.ttsVoiceId,
              ttsVoiceName: (params.ttsVoiceName as string | undefined) || defaults?.ttsVoiceName,
              ttsModel: (params.ttsModel as string | undefined) || defaults?.ttsModel,
              ttsInstructions: params.ttsInstructions as string | undefined,
              ttsSpeed: params.ttsSpeed != null ? Number(params.ttsSpeed) : undefined,
            });
            return ok({ agentId, config });
          }

          case "get_config": {
            const agentId = (params.agentId as string) || "main";
            const config = getAgentVoiceConfig(agentId);
            const creds = listVoiceCredentials();
            return ok({
              agentId,
              config: config || {},
              credentials: creds.map((c) => ({ id: c.credentialId, provider: c.provider, preview: c.preview })),
            });
          }

          default:
            return fail("unknown_action", `Unknown: ${action}`);
        }
      } catch (err: any) {
        return fail("error", err.message);
      }
    },
  };
}
