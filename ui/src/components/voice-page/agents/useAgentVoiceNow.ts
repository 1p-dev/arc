import { useAgentVoice, type AgentVoice } from "@/components/agent-voice/useAgentVoice";
import { useVoiceAnswers, type Answers, type Step } from "@/components/agent-voice/useVoiceAnswers";
import { savedVoiceName } from "@/components/agent-voice/voice-name";
import { firstServing } from "@/components/settings/voice-service";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { builtInVoiceName, noVoiceAccount, ownVoiceCannotSpeak, voiceTraits } from "./agent-voice-words";
import { useProviderVoices } from "./useProviderVoices";

/** A voice's sample, for a play button; absent when its provider gives none. */
export type VoiceSample = { voiceId: string; name: string; url: string };

export type AgentVoiceNow = {
  voice: AgentVoice;
  answers: Answers | null;
  /** What it uses now could not be read, so nothing here says it. */
  answersFailed: boolean;
  readAnswersAgain: () => void;
  /** The voice in a word or two: its own by name, or "Standard voice". */
  title: string;
  /** The provider its replies are spoken on now, by name. */
  provider: string | undefined;
  /** The provider its replies are spoken on now, by id: its own voice's, else the standard voice's. */
  speaksOn: string | undefined;
  /** What it sounds like, who speaks it, and what it is used for. */
  about: string;
  sample: VoiceSample | undefined;
  /** What the standard voice is now, for the first choice of the Change window. */
  standard: { line: string; sample: VoiceSample | undefined };
  /** Its calls run on a live model now; undefined until the runtime's answer for a call is in. */
  fastCalls: boolean | undefined;
  /** The installation's kind of call, for an agent without a choice of its own; undefined until read. */
  installationCalls: "chained" | "realtime" | undefined;
  /** The model its calls speak with when it is not the speech model chosen for it. */
  callsSpeakWith: string | undefined;
  /** A voice's name on a provider, where one is known. */
  voiceName: (provider: string, voiceId: string) => string | undefined;
};

/** What no connected voice account leaves out, for a person: the runtime's own sentence for it is written for an agent. */
const NO_AUDIO_ACCOUNT = "It can’t make audio files until ElevenLabs or OpenAI is connected, under Accounts & Pools.";

export function usedFor(answers: Answers | null, reply: Step | undefined, noAccount: boolean): string {
  if (!answers) return "";
  const call = answers.call;
  // With no voice account no call speaks, whoever the list would have named.
  const speaking = call?.refusal || noAccount ? undefined : call?.steps.find((step) => step.step === "speaking");
  const replies = !speaking?.provider
    ? "Used for its spoken replies."
    : speaking.provider === reply?.provider
      ? "Used for its spoken replies and calls."
      : `Used for its spoken replies. Its calls speak with ${voiceProviderLabel(speaking.provider)}.`;
  // Audio it makes reads the same order, and passes by a service that makes no clips.
  const clip = answers["audio-say"];
  if (clip?.refusal && !answers["spoken-reply"]?.refusal) {
    const why = clip.refusal.code === "provider_not_connected" ? NO_AUDIO_ACCOUNT : `It can’t make audio: ${clip.refusal.message}`;
    return `${replies} ${why}`;
  }
  const clipProvider = clip?.steps[0]?.provider;
  return clipProvider && clipProvider !== reply?.provider
    ? `${replies} Audio it makes speaks with ${voiceProviderLabel(clipProvider)}.`
    : replies;
}

/**
 * One agent's voice as it is now, for every place that says or changes it: the Voice page's pane, the agent's own page
 * and Chat settings. What it uses is the voice resolver's answer (`voice.config.get` with `route`), never worked out
 * here; the names and samples are the provider's voice list.
 */
export function useAgentVoiceNow(agentId: string): AgentVoiceNow {
  const voice = useAgentVoice(agentId);
  const { config, ownVoice, fastVoice, realtimeWith } = voice;
  // Read again after every save.
  const { answers, failed: answersFailed, readAgain: readAnswersAgain } = useVoiceAnswers(
    agentId,
    `${config.updatedAt ?? ""}|${ownVoice}|${fastVoice.mode ?? "default"}|${realtimeWith.provider ?? ""}:${realtimeWith.voice ?? ""}`,
  );
  const { purposes } = useModelPurposes();

  const reply = answers?.["spoken-reply"]?.steps[0];
  const speaking = answers?.call?.steps.find((step) => step.step === "speaking");
  // The window's own list is in hand for the provider it shows; another provider's is read, when it has one to read.
  const elsewhere = (provider: string | undefined) =>
    provider && provider !== voice.provider && voice.providers.includes(provider) ? provider : undefined;
  const replyVoices = useProviderVoices(elsewhere(reply?.provider));
  const callVoices = useProviderVoices(elsewhere(speaking?.provider));
  const record = (provider: string | undefined, voiceId: string | undefined): VoiceProviderVoiceRecord | undefined => {
    if (!provider || !voiceId) return undefined;
    const voices =
      provider === voice.provider ? voice.voices : provider === reply?.provider ? replyVoices : provider === speaking?.provider ? callVoices : [];
    return voices.find((entry) => entry.voiceId === voiceId);
  };
  const voiceName = (provider: string, voiceId: string) =>
    record(provider, voiceId)?.name ??
    (config.ttsVoiceId === voiceId ? config.ttsVoiceName : undefined) ??
    builtInVoiceName(voiceId);

  const spoken = record(reply?.provider, reply?.voice);
  const sampleOf = (entry: VoiceProviderVoiceRecord | undefined): VoiceSample | undefined =>
    entry?.previewUrl ? { voiceId: entry.voiceId, name: entry.name, url: entry.previewUrl } : undefined;

  const fastCalls = answers?.call ? answers.call.steps.some((step) => step.step === "conversing") : undefined;
  const ownProvider = config.ttsProvider?.trim().toLowerCase() || undefined;
  const callOwn = !fastCalls && speaking?.decidedBy === "agent" ? speaking.provider?.trim().toLowerCase() : undefined;
  const ownVoiceProvider = ownProvider ?? (callOwn || undefined);
  const own = record(ownProvider ?? voice.provider, config.ttsVoiceId);
  const uses = usedFor(answers, reply, noVoiceAccount(voice) !== undefined);
  const cannotSpeak = ownVoice ? ownVoiceCannotSpeak(ownVoiceProvider, voice.services.connections) : undefined;
  const shownProvider = (cannotSpeak ? ownVoiceProvider : reply?.provider) ?? (ownVoice ? ownProvider : undefined);
  const spokenName = reply?.provider && reply.voice ? voiceName(reply.provider, reply.voice) : undefined;
  const onNow = (name: string | undefined, provider: string) =>
    name ? `${name} on ${voiceProviderLabel(provider)} now.` : `${voiceProviderLabel(provider)} now.`;

  // With a voice of its own the resolver answers that voice, so the standard one is named by who leads the order.
  const lead = firstServing(purposes?.purposes.speech?.lists)?.provider;
  const standardLine = !ownVoice && reply?.provider ? onNow(spokenName, reply.provider) : lead ? onNow(undefined, lead) : "";

  return {
    voice,
    answers,
    answersFailed,
    readAnswersAgain,
    speaksOn: ownProvider ?? reply?.provider,
    title: ownVoice
      ? (own?.name ??
        savedVoiceName(config, []) ??
        (config.ttsVoiceId ? (builtInVoiceName(config.ttsVoiceId) ?? config.ttsVoiceId) : undefined) ??
        (ownProvider ? `${voiceProviderLabel(ownProvider)}’s usual voice` : "Its own voice"))
      : "Standard voice",
    provider: shownProvider ? voiceProviderLabel(shownProvider) : undefined,
    about: ownVoice
      ? [
          cannotSpeak ? "" : [voiceTraits(own), ownProvider ? voiceProviderLabel(ownProvider) : ""].filter(Boolean).join(" · ").replace(/(.)$/, "$1."),
          cannotSpeak ?? uses,
        ]
          .filter(Boolean)
          .join(" ")
      : [reply?.provider ? onNow(spokenName, reply.provider) : "", uses].filter(Boolean).join(" "),
    sample: sampleOf(ownVoice ? own : spoken),
    standard: {
      line: [standardLine, "Follows Services."].filter(Boolean).join(" "),
      sample: ownVoice ? undefined : sampleOf(spoken),
    },
    fastCalls,
    installationCalls: purposes ? (purposes.callMode ?? "chained") : undefined,
    callsSpeakWith:
      !noVoiceAccount(voice) && config.ttsModel?.trim() && speaking?.model && speaking.model !== config.ttsModel.trim()
        ? speaking.model
        : undefined,
    voiceName,
  };
}
