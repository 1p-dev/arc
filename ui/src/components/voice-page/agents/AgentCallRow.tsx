import { useId, type ReactNode } from "react";
import { PhoneOff } from "lucide-react";
import type { AgentVoice } from "@/components/agent-voice/useAgentVoice";
import { Badge } from "@/components/ui/badge";
import { Notice, NoticeText } from "@/components/ui/notice";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { VoiceLiveCallNotice } from "@/components/voice/VoiceLiveCallNotice";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { callSentence, fastCallProblem, noVoiceAccount } from "./agent-voice-words";
import { FastCallVoice } from "./FastCallVoice";
import type { AgentVoiceNow } from "./useAgentVoiceNow";

type Choice = "default" | "chained" | "realtime";

/** What a fast call still needs, while it can't be chosen; nothing while the services are still being read. */
function fastCallNeeds({ fastVoice: fast, services }: AgentVoice): string | undefined {
  if (fast.available) return undefined;
  if (!services.known) return services.failed ? "Which services can run one could not be read." : undefined;
  if (!fast.realtimeProviderConnected) return "Connect OpenAI or Grok (xAI) for voice to choose this.";
  return fast.openAiConnected
    ? "This needs OpenAI connected at its own public address."
    : "The voice service here can’t run fast calls on Grok (xAI). Connect OpenAI for voice, or update the voice service.";
}

/**
 * When you call it: what a call with the agent does now, and the choice between the installation's kind of call, a
 * standard one and a fast one, with the live model's voice under the choice that makes its calls fast.
 */
export function AgentCallRow({ agentName, now }: { agentName: string; now: AgentVoiceNow }) {
  const { voice, answers, fastCalls, installationCalls } = now;
  const { fastVoice, realtimeWith } = voice;
  const value: Choice = fastVoice.mode ?? "default";
  const wantsFast = value === "realtime" || (value === "default" && installationCalls === "realtime");
  const needs = fastCallNeeds(voice);
  const noAccount = noVoiceAccount(voice);
  const problem = fastCallProblem(answers, wantsFast, noAccount);
  const fastVoiceChoice = wantsFast || (value === "default" && fastCalls) ? <FastCallVoice realtimeWith={realtimeWith} /> : null;

  return (
    <VoiceSettingRow
      name="calls"
      title="When you call it"
      help={
        callSentence(answers, agentName, now.voiceName, noAccount) ??
        (now.answersFailed ? "What a call does now could not be read." : undefined)
      }
    >
      <div className="space-y-3">
        {!voice.voiceEnabled ? (
          <Notice role="status" tone="warning" data-voice-no-service>
            <PhoneOff aria-hidden="true" />
            <NoticeText>
              Calls are not set up on this installation. Set{" "}
              <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">VOICE_BOT_URL</code> on the runtime to
              connect its voice service.
            </NoticeText>
          </Notice>
        ) : null}
        <VoiceLiveCallNotice connections={voice.callConnections} />
        <RadioGroup
          aria-label="When you call it"
          value={value}
          disabled={fastVoice.saving}
          onValueChange={(next) => void fastVoice.setMode(next === "default" ? null : (next as "chained" | "realtime"))}
          className="gap-3"
        >
          <CallChoice
            value="default"
            title="Same as other agents"
            help={
              !noAccount && installationCalls
                ? `A ${installationCalls === "realtime" ? "fast" : "standard"} call now. Set in Services.`
                : "Set in Services."
            }
          >
            {value === "default" ? fastVoiceChoice : null}
          </CallChoice>
          <CallChoice
            value="chained"
            title="Standard call"
            help="The agent itself listens, thinks and speaks in its own voice."
          />
          <CallChoice
            value="realtime"
            title="Fast call"
            mark={
              <Badge variant="outline" className="text-[10px]" title="Fast calls are still being tested">
                Beta
              </Badge>
            }
            help={
              <>
                A live model talks for it. Quicker, but not the agent itself.
                {needs ? <span className="block">{needs}</span> : null}
              </>
            }
            // Once chosen it can always be changed back, so only the way in is closed.
            disabled={!fastVoice.available && value !== "realtime"}
          >
            {value === "realtime" ? fastVoiceChoice : null}
          </CallChoice>
        </RadioGroup>
        {problem ? (
          <p role="status" data-fast-call-problem className="text-xs leading-[18px] text-muted-foreground">
            {problem}
          </p>
        ) : null}
      </div>
    </VoiceSettingRow>
  );
}

function CallChoice({
  value,
  title,
  mark,
  help,
  disabled,
  children,
}: {
  value: Choice;
  title: string;
  mark?: ReactNode;
  help: ReactNode;
  disabled?: boolean;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="flex items-start gap-2.5">
      <RadioGroupItem
        id={id}
        value={value}
        disabled={disabled}
        aria-labelledby={`${id}-title`}
        aria-describedby={`${id}-help`}
        className="mt-0.5 shrink-0"
      />
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="block space-y-0.5">
          <span className="flex flex-wrap items-center gap-2 text-sm leading-5 text-foreground">
            <span id={`${id}-title`}>{title}</span>
            {mark}
          </span>
          <span id={`${id}-help`} className="block text-xs leading-[18px] text-muted-foreground">
            {help}
          </span>
        </label>
        {children}
      </div>
    </div>
  );
}
