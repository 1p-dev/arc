import { AlertTriangle, VolumeX } from "lucide-react";
import { Notice, NoticeText } from "@/components/ui/notice";
import type { AgentVoiceNow } from "./useAgentVoiceNow";

/**
 * What stands between an agent and speaking, under its voice wherever that is shown: a voice the account's plan refuses,
 * or replies its service can't speak, each in the runtime's words. Draws nothing when nothing does.
 */
export function AgentVoiceProblems({ now }: { now: AgentVoiceNow }) {
  const { voice, answers } = now;
  const plan = voice.voicePlan;
  const planRefusal = plan?.refused && plan.voiceId === voice.config.ttsVoiceId ? plan.message : undefined;
  const replyRefusal = answers?.["spoken-reply"]?.refusal?.message;
  if (!planRefusal && !replyRefusal) return null;
  return (
    <div className="mt-3 space-y-2">
      {planRefusal ? (
        <Notice role="status" tone="warning" data-voice-plan-refused>
          <AlertTriangle aria-hidden="true" />
          <NoticeText>{planRefusal}</NoticeText>
        </Notice>
      ) : null}
      {replyRefusal ? (
        <Notice role="status" tone="warning" data-voice-replies-not-spoken>
          <VolumeX aria-hidden="true" />
          <NoticeText>Its replies can’t be spoken: {replyRefusal}</NoticeText>
        </Notice>
      ) : null}
    </div>
  );
}
