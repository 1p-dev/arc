/**
 * The Inbox's arrival sounds and their on/off switch, as the bell had them: a quiet two-note cue, rising for good news
 * and falling for something that needs the operator, and a per-browser setting (on unless turned off).
 */
const SOUND_SETTING_KEY = "player-one:operator-inbox-sound";

let alertAudioContext: AudioContext | null = null;

export function readSoundPreference(): boolean {
  if (typeof window === "undefined") return true;
  try {
    const raw = window.localStorage.getItem(SOUND_SETTING_KEY);
    if (raw === null) return true;
    return raw !== "0";
  } catch {
    return true;
  }
}

export function writeSoundPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SOUND_SETTING_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage failures.
  }
}

type AudioWindow = Window & { webkitAudioContext?: typeof AudioContext };

/**
 * Two-voice notification cue. We pick the variant per-event so the
 * operator can tell from across the room whether a task failed or a
 * job completed without looking at the screen:
 *
 *   "positive"  rising perfect fourth (A5 -> D6, triangle), short and
 *               bright — used for plain Job complete / Job closed / info
 *               messages where no operator action is required.
 *   "negative"  falling minor third (B4 -> G4, square + a tiny bit of
 *               detune), darker timbre, slightly longer envelope —
 *               used for task_failure, plan rejected, pending
 *               operator_request, or anything that needs the operator
 *               to act.
 *
 * Both stay quiet (peak gain 0.06) so they don't dominate the room and
 * both share the same one-shot 2-note shape so the cadence still feels
 * like the same "Player One" sound family.
 */
export type AlertTone = "positive" | "negative";

export async function playAlertSound(tone: AlertTone = "negative"): Promise<void> {
  if (typeof window === "undefined") return;
  const AudioContextCtor = window.AudioContext ?? (window as AudioWindow).webkitAudioContext;
  if (!AudioContextCtor) return;

  if (!alertAudioContext) {
    alertAudioContext = new AudioContextCtor();
  }

  if (alertAudioContext.state === "suspended") {
    try {
      await alertAudioContext.resume();
    } catch {
      return;
    }
  }

  const makeTone = (
    startTime: number,
    fromHz: number,
    toHz: number,
    waveform: OscillatorType,
    durationSec: number,
  ) => {
    const oscillator = alertAudioContext!.createOscillator();
    const gain = alertAudioContext!.createGain();

    oscillator.type = waveform;
    oscillator.frequency.setValueAtTime(fromHz, startTime);
    oscillator.frequency.exponentialRampToValueAtTime(toHz, startTime + durationSec * 0.7);

    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.exponentialRampToValueAtTime(0.06, startTime + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

    oscillator.connect(gain);
    gain.connect(alertAudioContext!.destination);
    oscillator.start(startTime);
    oscillator.stop(startTime + durationSec + 0.01);
  };

  const now = alertAudioContext.currentTime;
  if (tone === "positive") {
    // Rising perfect fourth, bright triangle — completion / good news.
    makeTone(now, 880, 1100, "triangle", 0.16);
    makeTone(now + 0.16, 1175, 1320, "triangle", 0.2);
  } else {
    // Falling minor third, square wave — failure / needs attention.
    makeTone(now, 494, 392, "square", 0.2);
    makeTone(now + 0.22, 392, 330, "square", 0.24);
  }
}
