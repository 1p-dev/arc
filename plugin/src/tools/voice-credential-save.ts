/**
 * Tool: voice_setup
 *
 * Save voice API keys, list voices, set per-agent voice config.
 */

import { upsertVoiceCredential, listVoiceCredentials, listProviderVoices } from "../voice-credentials.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "../voice-config.js";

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
    apiKey: { type: "string", description: "Provider API key (save_credential)." },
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
            const apiKey = params.apiKey as string;
            if (!provider || !apiKey) return fail("missing_params", "provider and apiKey required");
            const r = upsertVoiceCredential({ provider, apiKey });
            return ok({ credentialId: r.credentialId, provider: r.provider, preview: r.preview });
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
            const config = setAgentVoiceConfig(agentId, {
              ttsProvider: params.provider as string | undefined,
              ttsVoiceId: params.ttsVoiceId as string | undefined,
              ttsVoiceName: params.ttsVoiceName as string | undefined,
              ttsModel: params.ttsModel as string | undefined,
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
