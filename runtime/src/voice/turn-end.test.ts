// The call's pause before the caller's turn ends has one default, `DEFAULT_TURN_END_SILENCE_MS`, which the gateway
// sends with every call. The voice-bot keeps a copy for a runtime that sends none; it is in Python, so it cannot
// import this one, and the copy is pinned here by source.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_TURN_END_SILENCE_MS } from "./turn-end.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..", "..");
const voiceBot = (...file: string[]) =>
  fs.readFileSync(path.join(repoRoot, "services", "voice-bot", "src", "voice_bot", ...file), "utf8");

describe("the pause before the caller's turn ends", () => {
  it("is about a second, the same in the voice-bot as here", () => {
    expect(DEFAULT_TURN_END_SILENCE_MS).toBe(1000);
    expect(voiceBot("turn_end.py")).toMatch(
      new RegExp(`^DEFAULT_TURN_END_SILENCE_MS = ${DEFAULT_TURN_END_SILENCE_MS}$`, "m"),
    );
  });

  it("is read by the voice-bot under the name the gateway sends it", () => {
    expect(voiceBot("models.py")).toContain('_pick(data, "turn_end_silence_ms", "turnEndSilenceMs")');
  });
});
