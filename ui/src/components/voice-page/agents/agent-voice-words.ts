import { realtimeVoiceName, type AgentVoice, type AgentVoiceConfig } from "@/components/agent-voice/useAgentVoice";
import type { Answers } from "@/components/agent-voice/useVoiceAnswers";
import type { VoiceConnectionStatus, VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { callLanguageName } from "@/lib/call-language";
import { voiceProviderLabel } from "@/lib/voice-providers";

/**
 * The words of an agent's voice, from what the runtime answers (its stored voice, and the voice resolver's answer for
 * each use). Pure: nothing here decides what an agent uses, it only says it.
 */

function capital(text: string): string {
  return text.replace(/_/g, " ").replace(/^./, (letter) => letter.toUpperCase());
}

/** A provider's built-in voice is a plain word ("marin"), named by it; an account's voice id is no name. */
export function builtInVoiceName(voiceId: string): string | undefined {
  return /^[a-z]{2,12}$/.test(voiceId) ? realtimeVoiceName(voiceId) : undefined;
}

/** A voice's traits in a few words, "Female · British · Soft". A long description is left out: it is a paragraph. */
export function voiceTraits(voice: VoiceProviderVoiceRecord | undefined): string {
  if (!voice) return "";
  const description = voice.description && voice.description.length <= 40 ? voice.description : undefined;
  return [voice.gender, voice.accent, description]
    .filter((trait): trait is string => Boolean(trait?.trim()))
    .map((trait) => capital(trait.trim()))
    .join(" · ");
}

/** The agent's line in the list: its own voice by name, or Standard voice, and that its calls are fast. */
export function agentVoiceLine(summary: {
  config: AgentVoiceConfig;
  ownVoice: boolean;
  fastCalls: boolean;
}): string {
  const { config, ownVoice, fastCalls } = summary;
  const provider = config.ttsProvider?.trim();
  const own = config.ttsVoiceName?.trim() || (provider ? `Its own, on ${voiceProviderLabel(provider)}` : "Its own voice");
  return [ownVoice ? own : "Standard voice", ...(fastCalls ? ["Fast calls"] : [])].join(" · ");
}

export type NoVoiceAccount = "unconnected" | "unusable";
type VoiceAccounts = { services: Pick<AgentVoice["services"], "known" | "connections">; providers: readonly string[] };

/**
 * Whether no voice account can serve now, once the connections are known: "unconnected" when each provider's own reason
 * is plain not-connected, "unusable" for any other (switched off, resting, outside the chat's pool). A call runs only on
 * one that serves, so the resolver's providers for a call are then the list's first guesses, not who would speak.
 */
export function noVoiceAccount({ services, providers }: VoiceAccounts): NoVoiceAccount | undefined {
  if (!services.known || providers.length > 0) return undefined;
  return services.connections.every((entry) => entry.connected === false && entry.reason === "not-connected")
    ? "unconnected"
    : "unusable";
}

/** What an agent's own voice says when its provider can't serve: a reply on it stays unspoken, never moved to another. */
export function ownVoiceCannotSpeak(provider: string | undefined, connections: VoiceConnectionStatus[]): string | undefined {
  const entry = connections.find((connection) => connection.provider === provider);
  if (!entry || entry.connected !== false) return undefined;
  return entry.reason === "not-connected"
    ? `It can’t speak with this voice until ${voiceProviderLabel(entry.provider)} is connected, under Accounts & Pools.`
    : "It can’t speak with this voice right now.";
}

/** What happens when you call the agent, in one sentence, from the resolver's answer for a call started in a chat. */
export function callSentence(
  answers: Answers | null,
  agentName: string,
  voiceName: (provider: string, voiceId: string) => string | undefined,
  noAccount?: "unconnected" | "unusable",
): string | undefined {
  const call = answers?.call;
  if (!call) return undefined;
  if (noAccount) {
    return `A call would not start: no voice account ${noAccount === "unconnected" ? "is connected" : "can be used right now"}.`;
  }
  if (call.refusal) return `A call would not start: ${call.refusal.message}`;
  const step = (name: string) => call.steps.find((entry) => entry.step === name);
  const conversing = step("conversing");
  if (conversing?.provider) {
    return `${voiceProviderLabel(conversing.provider)}’s live model listens and answers. It can ask ${agentName} to do things.`;
  }
  const listening = step("listening");
  const speaking = step("speaking");
  const listens = listening?.provider ? `${voiceProviderLabel(listening.provider)} listens` : "Nothing can listen now";
  const speaker = speaking?.provider
    ? ((speaking.voice ? voiceName(speaking.provider, speaking.voice) : undefined) ?? voiceProviderLabel(speaking.provider))
    : undefined;
  return speaker
    ? `${listens}, ${agentName} answers with its own model, and ${speaker} speaks.`
    : `${listens}, and nothing can speak now.`;
}

/** Why a call is not on the live model its settings name, when it is not. */
export function fastCallProblem(answers: Answers | null, wantsFast: boolean, noAccount?: NoVoiceAccount) {
  const call = answers?.call;
  if (!call || call.refusal || noAccount) return undefined;
  const conversing = call.steps.find((entry) => entry.step === "conversing");
  if (wantsFast && !conversing) return "No live model can serve now, so its calls are standard ones until one can.";
  const passed = conversing?.passedBy?.[0];
  return passed
    ? `Its voice on fast calls is on ${voiceProviderLabel(passed.key)}, which can’t serve now: ${passed.why}.`
    : undefined;
}

/** Who turns the voice notes you send it into text. The same for every agent. */
export function voiceNotesSentence(answers: Answers | null): string | undefined {
  const step = answers?.transcription?.steps[0];
  if (!answers?.transcription) return undefined;
  if (step?.decidedBy === "config") return "A transcriber on this machine turns them into text, for every agent.";
  return step?.provider
    ? `${voiceProviderLabel(step.provider)} turns them into text, for every agent.`
    : "Nothing can turn them into text now.";
}

/**
 * What was set for the agent by asking it, which has no control on the page: said, so nothing decides unseen.
 * `callsSpeakWith` is the model its calls speak with when they can't stream its own speech model.
 */
export function setByAsking(config: AgentVoiceConfig, callsSpeakWith?: string): Array<[label: string, value: string]> {
  const lines: Array<[string, string | undefined]> = [
    [
      "Speech model",
      config.ttsModel?.trim() &&
        `${config.ttsModel.trim()}${callsSpeakWith ? ` (its calls speak with ${callsSpeakWith})` : ""}`,
    ],
    ["Model for reading with expression", config.narrationModel?.trim()],
    [
      "Listens on calls with",
      [config.sttProvider?.trim() ? voiceProviderLabel(config.sttProvider.trim().toLowerCase()) : "", config.sttModel?.trim()]
        .filter(Boolean)
        .join(", "),
    ],
    ["Language", config.sttLanguage?.trim() ? callLanguageName(config.sttLanguage.trim()) : undefined],
    ["Speed", typeof config.ttsSpeed === "number" ? `${config.ttsSpeed}×` : undefined],
    ["Speaking style", config.ttsInstructions?.trim()],
    ["Steadiness when reading", typeof config.narrationStability === "number" ? String(config.narrationStability) : undefined],
  ];
  return lines.filter((line): line is [string, string] => Boolean(line[1]));
}

/** What choosing Standard voice clears besides the voice (the runtime's `AGENT_OWN_VOICE_FIELDS`), when any is set. */
export function clearedWithStandardVoice(config: AgentVoiceConfig): string | undefined {
  const cleared = [
    ...(config.ttsModel?.trim() ? ["speech model"] : []),
    ...(config.narrationModel?.trim() ? ["model for reading with expression"] : []),
    ...(config.sttProvider?.trim() || config.sttModel?.trim() ? ["listening service on calls"] : []),
  ];
  if (cleared.length === 0) return undefined;
  const last = cleared[cleared.length - 1];
  const words = cleared.length === 1 ? last : `${cleared.slice(0, -1).join(", ")} and ${last}`;
  return `This also clears its own ${words}.`;
}

/**
 * What choosing a voice on another service changes: the service that speaks for the agent, always said, then what goes
 * with it (the runtime drops the old service's models, and listening of its own moves too). `speaksOn` is the service
 * it speaks on now, for an agent with none stored.
 */
export function changedWithProvider(
  config: AgentVoiceConfig,
  provider: string | undefined,
  speaksOn?: string,
): string | undefined {
  const from = config.ttsProvider?.trim().toLowerCase() || undefined;
  if (!provider || provider === (from ?? speaksOn)) return undefined;
  const listensOn = config.sttProvider?.trim().toLowerCase();
  const listens = listensOn && listensOn !== provider ? ", and listen with it on calls" : "";
  const parts = [
    `This makes it speak with ${voiceProviderLabel(provider)}${listens}.`,
    ...(from && (config.ttsModel?.trim() || config.narrationModel?.trim())
      ? [`The models chosen for it on ${voiceProviderLabel(from)} are cleared.`]
      : []),
  ];
  return parts.join(" ");
}
