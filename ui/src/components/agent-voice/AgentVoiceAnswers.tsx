import { useId } from "react";
import { VolumeX } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { voiceUseLabel } from "@/components/settings/model-lists/voice-uses";
import { realtimeVoiceName } from "./useAgentVoice";
import type { Answers, Step } from "./useVoiceAnswers";

/**
 * Who decided, in the words the Voice Models page uses, for the list each function reads. A realtime call names its
 * Realtime with, the control under Call mode that changes it: the agent's own, or Default (2026-11-17).
 */
function levelWords(step: Step, list: string): string {
  switch (step.decidedBy) {
    case "agent":
      if (step.step === "conversing") return "its Realtime with";
      // What its calls listen with sits beside the voice (voice routing phase 3).
      return step.step === "listening" ? "its own setting" : "its own voice";
    case "call-mode":
      return "its call mode, Realtime; Realtime with: Default";
    case "request":
      return "named by the call";
    // The installation's call mode chose realtime (voice routing phase 3), or a transcriber the config names.
    case "config":
      return step.step === "conversing" ? "the installation's call mode; Realtime with: Default" : "the config";
    default:
      return `the ${list} list`;
  }
}

/** A voice's name: the provider's list, else the name saved with the agent's own voice. */
type VoiceNames = { voices: readonly VoiceProviderVoiceRecord[]; saved?: { id?: string; name?: string } };

function voiceName(id: string, names: VoiceNames): string | undefined {
  return (
    names.voices.find((entry) => entry.voiceId === id)?.name ?? (names.saved?.id === id ? names.saved.name : undefined)
  );
}

function stepWords(step: Step | undefined, list: string, names: VoiceNames): string {
  if (!step?.provider) return "Nothing can serve now";
  // A realtime call's voice is one of its model's built-in voices, named as the runtime names them.
  const voice = step.voice
    ? (voiceName(step.voice, names) ?? (step.step === "conversing" ? realtimeVoiceName(step.voice) : undefined))
    : undefined;
  return `${voiceProviderLabel(step.provider)}${voice ? `, ${voice}` : ""} (${levelWords(step, list)})`;
}

/**
 * What this agent uses now for each voice use, and which level decided it: the voice resolver's answer, the same one
 * the call log names and the Voice Models tabs show (voice-routing plan, section 02: "the agent's voice page shows,
 * for each function, what it will use and which level decided"). The words are the Voice Models page's "Used for".
 */
export function AgentVoiceAnswers({
  answers,
  voices,
  saved,
  nested = false,
}: {
  /** The voice resolver's answers, which the editor reads once (`useVoiceAnswers`). */
  answers: Answers | null;
  voices: readonly VoiceProviderVoiceRecord[];
  /** The agent's saved voice id and name, for a voice the provider's list does not hold. */
  saved?: { id?: string; name?: string };
  /** Under a nested section title (Chat settings), a level lower. */
  nested?: boolean;
}) {
  const headingId = useId();
  const Heading = nested ? "h4" : "h3";
  if (!answers) return null;
  const names: VoiceNames = { voices, ...(saved ? { saved } : {}) };
  const call = answers.call;
  const conversing = call?.steps.find((step) => step.step === "conversing");
  const listening = call?.steps.find((step) => step.step === "listening");
  const speaking = call?.steps.find((step) => step.step === "speaking");
  const reply = answers["spoken-reply"];
  const clip = answers["audio-say"];
  const rows: Array<[string, string]> = conversing
    ? [[voiceUseLabel("realtime-calls"), stepWords(conversing, "Realtime", names)]]
    : [
        [
          voiceUseLabel("calls-listening"),
          call?.refusal ? call.refusal.message : stepWords(listening, "Listening on calls", names),
        ],
        [voiceUseLabel("calls-speaking"), call?.refusal ? call.refusal.message : stepWords(speaking, "Speech", names)],
      ];
  rows.push([voiceUseLabel("spoken-replies"), reply?.refusal ? reply.refusal.message : stepWords(reply?.steps[0], "Speech", names)]);
  // Audio clips and narration read Speech too, and pass by a provider that makes no clips.
  if (clip && clip.steps[0]?.provider !== reply?.steps[0]?.provider) {
    rows.push(["Audio and narration", clip.refusal ? clip.refusal.message : stepWords(clip.steps[0], "Speech", names)]);
  }
  rows.push([voiceUseLabel("voice-notes"), stepWords(answers.transcription?.steps[0], "Transcription", names)]);

  return (
    <section aria-labelledby={headingId} className="max-w-2xl space-y-2" data-agent-voice-answers>
      <Heading id={headingId} className="text-sm font-semibold text-foreground">
        What this agent uses now
      </Heading>
      <dl className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-sm">
        {rows.map(([use, words]) => (
          <div key={use} className="contents" data-voice-use={use}>
            <dt className="text-muted-foreground">{use}</dt>
            <dd className="min-w-0 text-foreground">{words}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/**
 * What a call with this agent uses right now, and why, in one line under Call mode: the voice resolver's answer for a
 * call from a chat. A realtime call names its provider and voice and what chose them (its Realtime with, or Default),
 * and says when the provider its Realtime with names cannot serve now.
 */
export function CallNow({
  answers,
  voices,
  saved,
  ownMode,
}: {
  answers: Answers | null;
  voices: readonly VoiceProviderVoiceRecord[];
  saved?: { id?: string; name?: string };
  /** The agent's own call mode; absent, the installation's decides. */
  ownMode?: "chained" | "realtime";
}) {
  const call = answers?.call;
  if (!call) return null;
  const names: VoiceNames = { voices, ...(saved ? { saved } : {}) };
  const conversing = call.steps.find((step) => step.step === "conversing");
  const speaking = call.steps.find((step) => step.step === "speaking");
  const listening = call.steps.find((step) => step.step === "listening");
  const passed = conversing?.passedBy?.[0];
  // The installation's call mode made it realtime: said by the answer, or, when its Realtime with chose the row, by the
  // agent having no call mode of its own.
  const installation =
    conversing?.decidedBy === "config" || (conversing?.decidedBy === "agent" && ownMode !== "realtime");
  const realtime = conversing
    ? [
        `A call runs realtime now: ${stepWords(conversing, "Realtime", names)}.`,
        ...(passed
          ? [`Realtime with names ${voiceProviderLabel(passed.key)}, which cannot serve now: ${passed.why}.`]
          : []),
        ...(installation
          ? ["Calls of an agent with no call mode of its own run realtime on this installation (Voice Models, Calls)."]
          : []),
      ].join(" ")
    : undefined;
  const text = call.refusal
    ? `A call would not start: ${call.refusal.message}`
    : (realtime ??
      `A call speaks with ${stepWords(speaking, "Speech", names)} and listens with ${stepWords(listening, "Listening on calls", names)}.`);
  return (
    <p className="text-xs text-muted-foreground" data-voice-call-now>
      {text}
    </p>
  );
}

/**
 * When the agent's spoken replies cannot speak, why, plainly, where its voice is chosen: the voice resolver's refusal
 * for a spoken reply (its voice's provider has no speech on this instance, or is turned off for spoken replies), so
 * the page never leaves an agent silent by a choice it allowed (mai, roll 92).
 */
export function RepliesNotSpoken({ answers }: { answers: Answers | null }) {
  const refusal = answers?.["spoken-reply"]?.refusal;
  if (!refusal) return null;
  return (
    <Notice tone="warning" data-voice-replies-not-spoken>
      <VolumeX aria-hidden="true" />
      <NoticeText>Spoken replies are not spoken: {refusal.message}</NoticeText>
    </Notice>
  );
}
