/**
 * The chat settings gallery's stand-in for an agent's voice (Chat settings › All chats › Voice › Voice for <agent>):
 * `voice.config.get` and `voice.config.set` kept per agent so a choice reads back, `voice.connections` with ElevenLabs
 * and OpenAI connected, ElevenLabs' voices in two groups, and an empty `voice.models` (Mai's provider is set, so the
 * order of the providers decides nothing here; the shell gateway's catch-all `{}` has no `providers`, which the
 * browser's voice settings cannot read). Mai speaks as Aria, her own voice, with Fast voice off, or on with
 * `?fastVoice=1` (the "Spoken replies (outside calls)" fold). There are enough voices for the list to scroll inside
 * its surface. Nothing here ships; it sits outside the app's entry graph.
 */
import type { GatewayClient } from "../src/gateway/client";
import type { ResponseFrame } from "../src/gateway/types";

const VOICES = [
  { voiceId: "aria", name: "Aria", category: "premade", gender: "female", accent: "american" },
  { voiceId: "brook", name: "Brook", category: "premade", gender: "male", accent: "british" },
  { voiceId: "cora", name: "Cora", category: "premade", gender: "female", accent: "irish" },
  { voiceId: "nina", name: "Nina", category: "professional", gender: "female", accent: "british" },
  { voiceId: "otto", name: "Otto", category: "professional", gender: "male", accent: "german" },
  ...["Isla", "Jude", "Kai", "Lena", "Milo", "Nora", "Owen", "Pia", "Quinn", "Rosa", "Sami", "Theo"].map((name, index) => ({
    voiceId: name.toLowerCase(),
    name,
    category: "professional",
    gender: index % 2 ? "male" : "female",
    accent: ["british", "american", "australian"][index % 3],
    age: index % 2 ? "middle_aged" : "young",
    description: `A clear, warm voice for ${index % 2 ? "narration" : "conversation"}.`,
  })),
];

export function installVoiceRuntime(gateway: GatewayClient): void {
  const fastVoice = new URLSearchParams(window.location.search).get("fastVoice") === "1";
  const configs: Record<string, Record<string, unknown>> = {
    main: { ttsProvider: "elevenlabs", ttsVoiceId: "aria", ttsVoiceName: "Aria", ...(fastVoice ? { realtimeMode: true } : {}) },
  };
  const ownVoice = (agentId: string) => Boolean(configs[agentId]?.ttsProvider || configs[agentId]?.ttsVoiceId);
  const original = gateway.request.bind(gateway);
  const reply = (method: string, payload: unknown): ResponseFrame => ({ type: "res", id: method, ok: true, payload });

  gateway.request = async (method: string, params: Record<string, unknown> = {}) => {
    const agentId = String(params.agentId ?? "main");
    if (method === "voice.config.get") {
      return reply(method, { config: configs[agentId] ?? {}, ownVoice: ownVoice(agentId), voiceEnabled: true });
    }
    if (method === "voice.config.set") {
      if (params.followLists) {
        const kept = { ...(configs[agentId] ?? {}) };
        for (const field of ["ttsProvider", "ttsVoiceId", "ttsVoiceName"]) delete kept[field];
        configs[agentId] = kept;
      }
      configs[agentId] = { ...(configs[agentId] ?? {}), ...((params.config as Record<string, unknown>) ?? {}) };
      return reply(method, { config: configs[agentId], ownVoice: ownVoice(agentId) });
    }
    if (method === "voice.connections") {
      return reply(method, {
        providers: [
          { provider: "elevenlabs", connected: true, liveCalls: true },
          { provider: "openai", connected: true, liveCalls: true },
        ],
      });
    }
    if (method === "voice.models") return reply(method, { revision: 1, providers: {} });
    if (method === "voice.provider.listVoices") return reply(method, { voices: params.provider === "elevenlabs" ? VOICES : [] });
    return original(method, params);
  };
}
