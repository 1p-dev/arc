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

  it("tracks speech whilst disabled and can emit when Auto is switched on", () => {
    const detector = new AudioGapDetector();
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.08, 320, false)).toBe(false);
    expect(feed(detector, clock, 0.003, 1_400, false)).toBe(false);
    expect(feed(detector, clock, 0.003, 20, true)).toBe(true);
  });

  it("honours a configured RMS floor", () => {
    const detector = new AudioGapDetector({ minimumRms: 0.05 });
    const clock = { now: 0 };

    expect(feed(detector, clock, 0.03, 600)).toBe(false);
    expect(feed(detector, clock, 0.003, 2_000)).toBe(false);
  });
});
