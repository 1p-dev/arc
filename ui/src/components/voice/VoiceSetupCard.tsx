import { Mic, X } from "lucide-react";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useVoiceSendRef } from "@/contexts/VoiceSendContext";
import { noVoiceAssignedText } from "@/gateway/voiceRefusal";
import { VOICE_SETUP_LABEL, voiceSetupRequest, type VoiceSetupNeed } from "./voiceRepairRequest";

function cardWords(need: VoiceSetupNeed): { title: string; text: string } {
  switch (need.kind) {
    case "refused":
      return {
        title: "The voice call did not start",
        text: need.reason ?? "Something went wrong before the call began. Try again.",
      };
    case "pool": {
      // The pool's name comes from the runtime, for the chat's own person only; never an account.
      const poolName = need.poolName?.trim();
      return {
        title: "This chat's pool has no voice account",
        text: poolName
          ? `This chat's pool ${poolName} has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to ${poolName}.`
          : "This chat's account pool has no voice account, so the call did not start.",
      };
    }
    case "connect":
      return {
        title: "Voice calling is not set up",
        text: "No voice provider is connected, so the call did not start. Connect OpenAI or ElevenLabs on the Accounts page, or ask the agent to walk you through it.",
      };
    case "voice":
      return {
        title: "This agent has no voice yet",
        text: noVoiceAssignedText(need.agentId),
      };
  }
}

/**
 * What a tap on Voice call found missing, above the composer: no voice
 * provider connected, no voice for the agent, or the runtime's reason for
 * refusing the start. Its button asks the agent to help, and only a click sends
 * that. The tap itself used to send "Set up voice
 * calling" or "Pick a voice" into the chat, shown as the operator's words
 * although they had only tapped Voice call (2026-11-16).
 */
export function VoiceSetupCard({
  need,
  onDone,
}: {
  need: VoiceSetupNeed;
  /** Called on dismiss and after the request is sent. */
  onDone: () => void;
}) {
  const sendRef = useVoiceSendRef();
  const { title, text } = cardWords(need);
  const setup = need.kind === "connect" || need.kind === "voice" ? { kind: need.kind, agentId: need.agentId } : null;
  return (
    <Notice tone="info" accent role="status" className="mb-2" data-voice-setup-card={need.kind}>
      <Mic aria-hidden="true" />
      <NoticeTitle>{title}</NoticeTitle>
      <NoticeEnd>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDone}
          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </NoticeEnd>
      <NoticeText>{text}</NoticeText>
      {setup && (
        <div className="mt-1">
          <button
            type="button"
            onClick={() => {
              const request = voiceSetupRequest(setup);
              sendRef.current?.(request.text, request.extraSystemPrompt, request.displayText);
              onDone();
            }}
            className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
          >
            {VOICE_SETUP_LABEL[setup.kind]}
          </button>
        </div>
      )}
    </Notice>
  );
}
