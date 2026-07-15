import { describe, expect, it } from "vitest";

import { AudioGapDetector } from "@/lib/audio-gap-detector";

function feed(
  detector: AudioGapDetector,
  state: { now: number },
  rms: number,
  durationMs: number,
  enabled = true,
): boolean {
  let emitted = false;
  for (let elapsed = 0; elapsed < durationMs; elapsed += 20) {
    emitted = detector.push(rms, state.now, enabled) || emitted;
    state.now += 20;
  }
  return emitted;
}

describe("AudioGapDetector", () => {
  it("emits once after sustained speech followed by a real pause", () => {
    const detector = new AudioGapDetector();
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.003, 400)).toBe(false);
    expect(feed(detector, clock, 0.08, 320)).toBe(false);
    expect(feed(detector, clock, 0.003, 1_080)).toBe(false);
    expect(feed(detector, clock, 0.003, 80)).toBe(true);
    expect(feed(detector, clock, 0.003, 2_000)).toBe(false);
  });

  it("does not mistake a short click for speech", () => {
    const detector = new AudioGapDetector();
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.003, 400)).toBe(false);
    expect(feed(detector, clock, 0.2, 40)).toBe(false);
    expect(feed(detector, clock, 0.003, 2_000)).toBe(false);
  });

  it("exposes the confirmed speech window for speech-armed recording", () => {
    const detector = new AudioGapDetector();
    const clock = { now: 0 };

    feed(detector, clock, 0.003, 400);
    feed(detector, clock, 0.08, 320);

    expect(detector.getSpeechStartedAt()).toBe(400);
    expect(detector.getLastSpeechAt()).toBe(700);
  });

  it("tracks speech whilst disabled and can emit when Auto is switched on", () => {
    const detector = new AudioGapDetector();
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.08, 320, false)).toBe(false);
    expect(feed(detector, clock, 0.003, 1_400, false)).toBe(false);
    expect(feed(detector, clock, 0.003, 20, true)).toBe(true);
  });

  it("applies a changed pause threshold without losing detected speech", () => {
    const detector = new AudioGapDetector({ minimumRecordingMs: 0 });

    expect(detector.push(0.08, 0, true)).toBe(false);
    expect(detector.push(0.08, 200, true)).toBe(false);
    expect(detector.push(0.003, 920, true, 1_100)).toBe(false);
    expect(detector.push(0.003, 921, true, 700)).toBe(true);
  });

  it("honours a configured RMS floor", () => {
    const detector = new AudioGapDetector({ minimumRms: 0.05 });
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.03, 600)).toBe(false);
    expect(feed(detector, clock, 0.003, 2_000)).toBe(false);
  });

  it("excludes paused time from end-of-speech detection", () => {
    const detector = new AudioGapDetector({
      minimumSpeechMs: 100,
      silenceMs: 500,
      minimumRecordingMs: 0,
    });

    expect(detector.push(0.08, 0, true)).toBe(false);
    expect(detector.push(0.08, 120, true)).toBe(false);
    detector.pause(150);
    expect(detector.push(0.003, 1_000, true)).toBe(false);
    detector.resume(1_150);
    expect(detector.push(0.003, 1_151, true)).toBe(false);
    expect(detector.push(0.003, 1_621, true)).toBe(true);
  });
});
