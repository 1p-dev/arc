import type { RecorderPhase } from "@/hooks/useAudioRecorder";

export type ContinueListeningReplyAction = "ignore" | "start" | "defer";
export type ContinueListeningPostSendAction = "close" | "wait" | "restart";

interface ContinueListeningReplyState {
  enabled: boolean;
  sessionActive: boolean;
  recorderPhase: RecorderPhase;
}

interface ContinueListeningPostSendState {
  enabled: boolean;
  sessionActive: boolean;
  submitted: boolean;
}

/** Decide how an assistant reply affects the active recorder loop. */
export function getContinueListeningReplyAction({
  enabled,
  sessionActive,
  recorderPhase,
}: ContinueListeningReplyState): ContinueListeningReplyAction {
  if (!enabled || !sessionActive) return "ignore";
  if (recorderPhase === "waiting") return "start";
  if (recorderPhase === "sending") return "defer";
  return "ignore";
}

/** Decide whether the recorder closes, waits, or re-arms after a send attempt. */
export function getContinueListeningPostSendAction({
  enabled,
  sessionActive,
  submitted,
}: ContinueListeningPostSendState): ContinueListeningPostSendAction {
  if (!enabled || !sessionActive) return "close";
  return submitted ? "wait" : "restart";
}
