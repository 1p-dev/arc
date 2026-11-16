import { useEffect, useId, useState } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import type { VoiceProviderVoiceRecord } from "@/gateway/voiceSettingsApi";
import { voiceProviderLabel } from "@/lib/voice-providers";
import { voiceUseLabel } from "@/components/settings/model-lists/voice-uses";

/**
 * One step of a voice function as the voice resolver answers it (`voice.config.get` with `route`, `answers`;
 * runtime/src/voice/resolver/answer.ts). Only what this read-out draws.
 */
type Step = { step: string; provider?: string; voice?: string; decidedBy: string; fixed?: boolean };
type Answer = { mode?: string; steps: Step[]; refusal?: { message: string } };
type Answers = Partial<Record<"call" | "spoken-reply" | "audio-say" | "transcription", Answer>>;

/** Who decided, in the words the Voice Models page uses, for the list each function reads. */
function levelWords(step: Step, list: string): string {
  switch (step.decidedBy) {
    case "agent":
      return "its own voice";
    case "fast-voice":
      return "Fast voice";
    case "request":
      return "named by the call";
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
  const voice = step.voice ? voiceName(step.voice, names) : undefined;
  return `${voiceProviderLabel(step.provider)}${voice ? `, ${voice}` : ""} (${levelWords(step, list)})`;
}

/** The agent's answers, read again whenever `revision` changes (a save). Null until read, or when the read failed. */
function useVoiceAnswers(agentId: string, revision: string): Answers | null {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  // Kept with the agent they were read for, so another agent's answers never show while a read is in flight.
  const [read, setRead] = useState<{ agentId: string; answers: Answers | null } | null>(null);
  useEffect(() => {
    if (status !== "connected") return;
    let live = true;
    gw.request("voice.config.get", { agentId, route: true })
      .then((res) => {
        const route = res.ok ? (res.payload as { route?: { answers?: Answers } } | undefined)?.route : undefined;
        if (live) setRead({ agentId, answers: route?.answers ?? null });
      })
      .catch(() => {
        if (live) setRead({ agentId, answers: null });
      });
    return () => {
      live = false;
    };
  }, [gw, agentId, revision, status]);
  return read?.agentId === agentId ? read.answers : null;
}

/**
 * What this agent uses now for each voice use, and which level decided it: the voice resolver's answer, the same one
 * the call log names and the Voice Models tabs show (voice-routing plan, section 02: "the agent's voice page shows,
 * for each function, what it will use and which level decided"). The words are the Voice Models page's "Used for".
 */
export function AgentVoiceAnswers({
  agentId,
  revision,
  voices,
  saved,
}: {
  agentId: string;
  revision: string;
  voices: readonly VoiceProviderVoiceRecord[];
  /** The agent's saved voice id and name, for a voice the provider's list does not hold. */
  saved?: { id?: string; name?: string };
}) {
  const headingId = useId();
  const answers = useVoiceAnswers(agentId, revision);
  if (!answers) return null;
  const names: VoiceNames = { voices, ...(saved ? { saved } : {}) };
  const call = answers.call;
  const conversing = call?.steps.find((step) => step.step === "conversing");
  const listening = call?.steps.find((step) => step.step === "listening");
  const speaking = call?.steps.find((step) => step.step === "speaking");
  const reply = answers["spoken-reply"];
  const clip = answers["audio-say"];
  const rows: Array<[string, string]> = conversing
    ? [[voiceUseLabel("fast-voice"), stepWords(conversing, "Live calls", names)]]
    : [
        [voiceUseLabel("calls-listening"), call?.refusal ? call.refusal.message : stepWords(listening, "Live calls", names)],
        [voiceUseLabel("calls-speaking"), call?.refusal ? call.refusal.message : stepWords(speaking, "Live calls", names)],
      ];
  rows.push([voiceUseLabel("spoken-replies"), reply?.refusal ? reply.refusal.message : stepWords(reply?.steps[0], "Speech", names)]);
  // Audio clips and narration read Speech too, and pass by a provider that makes no clips.
  if (clip && clip.steps[0]?.provider !== reply?.steps[0]?.provider) {
    rows.push(["Audio and narration", clip.refusal ? clip.refusal.message : stepWords(clip.steps[0], "Speech", names)]);
  }
  rows.push([voiceUseLabel("voice-notes"), stepWords(answers.transcription?.steps[0], "Transcription", names)]);

  return (
    <section aria-labelledby={headingId} className="max-w-2xl space-y-2" data-agent-voice-answers>
      <h3 id={headingId} className="text-sm font-semibold text-foreground">
        What this agent uses now
      </h3>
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
