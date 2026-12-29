export type AudioGapDetectorOptions = {
  /** Silence after recognised speech before the recording is complete. */
  silenceMs?: number;
  /** Sustained sound required before a click or tap counts as speech. */
  minimumSpeechMs?: number;
  /** Earliest point at which auto-submit can fire. */
  minimumRecordingMs?: number;
  /** Optional fixed floor, combined with the adaptive room-noise threshold. */
  minimumRms?: number;
};

const DEFAULT_SILENCE_MS = 1_100;
export const DEFAULT_MINIMUM_SPEECH_MS = 160;
const DEFAULT_MINIMUM_RECORDING_MS = 1_000;
const INITIAL_NOISE_FLOOR = 0.004;
const OPEN_FACTOR = 2.5;
const OPEN_MARGIN = 0.0025;

/**
 * Small adaptive voice-activity detector for one-shot browser recordings.
 * Feed it RMS samples and it emits once after real speech followed by a gap.
 */
export class AudioGapDetector {
  private readonly silenceMs: number;
  private readonly minimumSpeechMs: number;
  private readonly minimumRecordingMs: number;
  private readonly minimumRms: number;
  private noiseFloor = INITIAL_NOISE_FLOOR;
  private startedAt: number | undefined;
  private speechCandidateAt: number | undefined;
  private lastSpeechAt: number | undefined;
  private speechDetected = false;
  private emitted = false;
  private pausedAt: number | undefined;

  constructor(options: AudioGapDetectorOptions = {}) {
    this.silenceMs = options.silenceMs ?? DEFAULT_SILENCE_MS;
    this.minimumSpeechMs = options.minimumSpeechMs ?? DEFAULT_MINIMUM_SPEECH_MS;
    this.minimumRecordingMs = options.minimumRecordingMs ?? DEFAULT_MINIMUM_RECORDING_MS;
    this.minimumRms = options.minimumRms ?? 0;
  }

  push(rms: number, now: number, enabled: boolean, silenceMs = this.silenceMs): boolean {
    if (this.emitted) return false;
    if (this.pausedAt !== undefined) return false;
    if (this.startedAt === undefined) this.startedAt = now;

    const level = Number.isFinite(rms) ? Math.max(0, rms) : 0;
    const openLevel = Math.max(this.minimumRms, this.noiseFloor * OPEN_FACTOR + OPEN_MARGIN);
    const aboveFloor = level >= openLevel;

    // Ease down towards quieter rooms, but let the floor rise only very slowly
    // so speech cannot teach the detector that the speaker is background noise.
    if (level < this.noiseFloor) {
      this.noiseFloor = this.noiseFloor * 0.95 + level * 0.05;
    } else if (!aboveFloor) {
      this.noiseFloor *= 1.0004;
    }
    this.noiseFloor = Math.min(0.02, Math.max(0.0008, this.noiseFloor));

    if (aboveFloor) {
      this.speechCandidateAt ??= now;
      if (this.speechDetected || now - this.speechCandidateAt >= this.minimumSpeechMs) {
        this.speechDetected = true;
        this.lastSpeechAt = now;
      }
      return false;
    }

    if (!this.speechDetected) {
      this.speechCandidateAt = undefined;
      return false;
    }

    if (
      enabled &&
      this.lastSpeechAt !== undefined &&
      now - this.lastSpeechAt >= Math.max(0, silenceMs) &&
      now - this.startedAt >= this.minimumRecordingMs
    ) {
      this.emitted = true;
      return true;
    }
    return false;
  }

  /** Timestamp of the first above-floor sample in confirmed speech. */
  getSpeechStartedAt(): number | undefined {
    return this.speechDetected ? this.speechCandidateAt : undefined;
  }

  /** Timestamp of the most recent above-floor sample in confirmed speech. */
  getLastSpeechAt(): number | undefined {
    return this.speechDetected ? this.lastSpeechAt : undefined;
  }

  /** True once confirmed speech has paused long enough to warn before auto-sending. */
  isPendingAutoSend(now: number, enabled: boolean, triggerSilenceMs = 650): boolean {
    return Boolean(enabled && !this.emitted && this.pausedAt === undefined && this.speechDetected && this.lastSpeechAt !== undefined && now - this.lastSpeechAt >= triggerSilenceMs);
  }

  pause(now: number): void {
    this.pausedAt ??= now;
  }

  resume(now: number): void {
    if (this.pausedAt === undefined) return;
    const pausedFor = Math.max(0, now - this.pausedAt);
    const shift = (value: number | undefined) => (
      value === undefined ? undefined : value + pausedFor
    );
    this.startedAt = shift(this.startedAt);
    this.speechCandidateAt = shift(this.speechCandidateAt);
    this.lastSpeechAt = shift(this.lastSpeechAt);
    this.pausedAt = undefined;
  }
}
