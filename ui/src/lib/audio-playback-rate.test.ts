/** @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AUDIO_PLAYBACK_RATE_STORAGE_KEY,
  readAudioPlaybackRate,
  rememberAudioPlaybackRate,
} from "@/lib/audio-playback-rate";

afterEach(() => {
  vi.restoreAllMocks();
  rememberAudioPlaybackRate(1);
  window.localStorage.clear();
});

describe("the remembered audio playback rate", () => {
  it("is 1 until a speed is picked, and 1 leaves no key behind", () => {
    expect(readAudioPlaybackRate()).toBe(1);
    expect(rememberAudioPlaybackRate(1.75)).toBe(true);
    expect(readAudioPlaybackRate()).toBe(1.75);
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBe("1.75");

    rememberAudioPlaybackRate(1);
    expect(window.localStorage.getItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY)).toBeNull();
  });

  it.each(["fast", "", "NaN", "Infinity", "0", "-2", "16", "1e400"])(
    "reads a stored %j as 1",
    (stored) => {
      window.localStorage.setItem(AUDIO_PLAYBACK_RATE_STORAGE_KEY, stored);
      expect(readAudioPlaybackRate()).toBe(1);
    },
  );

  it.each([0, 0.1, 4.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "refuses %s and keeps the speed already chosen",
    (rate) => {
      rememberAudioPlaybackRate(1.5);
      expect(rememberAudioPlaybackRate(rate)).toBe(false);
      expect(readAudioPlaybackRate()).toBe(1.5);
    },
  );

  it("holds the choice for the page when storage refuses it", () => {
    const refused = () => {
      throw new DOMException("refused", "SecurityError");
    };
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(refused);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(refused);

    expect(readAudioPlaybackRate()).toBe(1);
    expect(rememberAudioPlaybackRate(2)).toBe(true);
    expect(readAudioPlaybackRate()).toBe(2);
  });
});
