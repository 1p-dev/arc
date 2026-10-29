/**
 * The speed the chat's compact audio player plays at, remembered in this
 * browser (operator, 2026-10-29: the mini player should remember its playback
 * speed). Picked with the player's speed button or the native controls' speed
 * menu, and applied to every clip, so a Speak back reply autoplays at the
 * chosen speed. Browser-local like the working animation: it changes nothing
 * anyone else hears.
 *
 * This is the listener's speed, not the agent's: the agent's Voice > Speed is
 * a synthesis setting, and Eleven v4 takes none.
 */
export const AUDIO_PLAYBACK_RATE_STORAGE_KEY = "aa:audioPlaybackRate";

/** The range every browser plays without throwing. */
const MIN_RATE = 0.25;
const MAX_RATE = 4;

/** Holds the choice for this page when storage refuses it (private mode, quota). */
let fallback: number | null = null;

function parseRate(value: unknown): number | null {
  const rate = typeof value === "string" ? Number(value) : value;
  return typeof rate === "number" && Number.isFinite(rate) && rate >= MIN_RATE && rate <= MAX_RATE
    ? rate
    : null;
}

export function readAudioPlaybackRate(): number {
  if (fallback !== null) return fallback;
  try {
    return parseRate(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)) ?? 1;
  } catch {
    return 1;
  }
}

/** Remembers `rate`. Returns false, remembering nothing, for a rate outside the playable range. */
export function rememberAudioPlaybackRate(rate: number): boolean {
  if (parseRate(rate) === null) return false;
  try {
    if (rate === 1) window.localStorage.removeItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY);
    else window.localStorage.setItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY, String(rate));
    fallback = null;
  } catch {
    fallback = rate;
  }
  return true;
}
