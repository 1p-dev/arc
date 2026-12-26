import { Mic, X } from "lucide-react";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import { useVoiceSendRef } from "@/contexts/VoiceSendContext";
import { VOICE_SETUP_LABEL, voiceSetupRequest, type VoiceSetupNeed } from "./voiceRepairRequest";

/**
 * What a tap on Voice call found missing, above the composer: no voice
 * provider connected, or no voice for the agent. Its button asks the agent to
 * help, and only a click sends that. The tap itself used to send "Set up voice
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
  const pool = need.kind === "pool";
  const poolName = need.poolName?.trim();
  const title = pool
    ? "This chat's pool has no voice account"
    : need.kind === "connect"
      ? "Voice calling is not set up"
      : "This agent has no voice yet";
  // The pool's name comes from the runtime, for the chat's own person only; never an account.
  const text = pool
    ? poolName
      ? `This chat's pool ${poolName} has no voice account, so the call did not start. Switch the chat's pool, or add a voice account to ${poolName}.`
      : "This chat's account pool has no voice account, so the call did not start."
    : need.kind === "connect"
      ? "No voice provider is connected, so the call did not start. Connect OpenAI or ElevenLabs on the Accounts page, or ask the agent to walk you through it."
      : `${need.agentId ? `${need.agentId} has` : "This agent has"} no voice assigned, so the call did not start. Pick one in the agent's Settings > Voice, or ask the agent to help you choose.`;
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
      {need.kind !== "pool" && (
        <div className="mt-1">
          <button
            type="button"
            onClick={() => {
              const request = voiceSetupRequest({ ...need, kind: need.kind === "voice" ? "voice" : "connect" });
              sendRef.current?.(request.text, request.extraSystemPrompt, request.displayText);
              onDone();
            }}
            className="inline-flex items-center px-2 py-1 rounded-lg border border-info/30 bg-info/5 text-info text-[11px] font-medium hover:bg-info/10 transition-colors"
          >
            {VOICE_SETUP_LABEL[need.kind === "voice" ? "voice" : "connect"]}
          </button>
        </div>
      )}
    </Notice>
  );
}
