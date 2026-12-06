/**
 * Pure policy and playback guards for the Continue listening hands-free dictation loop (T-1206).
 *
 * Rules:
 * 1. Never listen while a spoken reply (`audio_say` / `<audio>` / voice call orb) is playing,
 *    and wait `CONTINUE_LISTENING_REARM_GAP_MS` (700 ms) after playback ends before rearming.
 * 2. When the optional "Pause after a few hands-free turns" setting is enabled,
 *    cap automatic hands-free rounds at `MAX_HANDS_FREE_ROUNDS` (3) in a row
 *    without a deliberate operator action; off by default so the loop keeps going.
 */

export const CONTINUE_LISTENING_REARM_GAP_MS = 700;
export const MAX_HANDS_FREE_ROUNDS = 3;

/** Returns true if a voice call orb is active or any HTMLAudioElement in the document is currently playing. */
export function isAgentAudioPlaybackActive(voiceMode: boolean): boolean {
  if (voiceMode) return true;
  if (typeof document === "undefined") return false;
  const elements = document.querySelectorAll("audio");
  for (let i = 0; i < elements.length; i++) {
    const el = elements[i];
    if (!el.paused && !el.ended) {
      return true;
    }
  }
  return false;
}

export type HandsFreeRearmDecision = "rearm" | "pause-cap" | "block-playback" | "skip";

export function decideHandsFreeRearm(input: {
  enabled: boolean;
  sessionActive: boolean;
  documentHidden: boolean;
  playbackActive: boolean;
  dictationIdle: boolean;
  recorderIdle: boolean;
  handsFreeRoundsCompleted: number;
  /** Optional round cap ("Pause after a few hands-free turns"); false by default. */
  roundCapEnabled?: boolean;
}): HandsFreeRearmDecision {
  if (!input.enabled || !input.sessionActive || input.documentHidden) {
    return "skip";
  }
  if (!input.dictationIdle || !input.recorderIdle) {
    return "skip";
  }
  if (input.playbackActive) {
    return "block-playback";
  }
  if (input.roundCapEnabled && input.handsFreeRoundsCompleted >= MAX_HANDS_FREE_ROUNDS) {
    return "pause-cap";
  }
  return "rearm";
}
