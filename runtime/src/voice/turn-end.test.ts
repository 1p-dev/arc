// The call's pause before the caller's turn ends: three choices for the installation (`agents.defaults.callTurnPause`)
// and one default, which the gateway sends with every call. The voice-bot keeps a copy of the default for a runtime
// that sends none, and its own range; it is in Python, so it cannot import these, and the copy is pinned by source.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { AgentDefaultsSchema } from "../config/zod-schema.agent-defaults.js";
import {
  CALL_TURN_PAUSES,
  callTurnEndSilenceMs,
  DEFAULT_CALL_TURN_PAUSE,
  DEFAULT_TURN_END_SILENCE_MS,
} from "./turn-end.js";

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

  it("keeps every choice inside the range the voice-bot holds a pause to", () => {
    const python = voiceBot("turn_end.py");
    const bound = (name: string) => Number(new RegExp(`^${name} = (\\d+)$`, "m").exec(python)?.[1]);
    for (const ms of Object.values(CALL_TURN_PAUSES)) {
      expect(ms).toBeGreaterThanOrEqual(bound("TURN_END_SILENCE_MS_MIN"));
      expect(ms).toBeLessThanOrEqual(bound("TURN_END_SILENCE_MS_MAX"));
    }
  });
});

describe("the installation's pause", () => {
  const withPause = (callTurnPause: unknown) => ({ agents: { defaults: { callTurnPause } } }) as PlayerOneConfig;

  it("is normal, about a second, until the operator chooses another", () => {
    expect(DEFAULT_CALL_TURN_PAUSE).toBe("normal");
    expect(callTurnEndSilenceMs({})).toBe(DEFAULT_TURN_END_SILENCE_MS);
    expect(callTurnEndSilenceMs(withPause(undefined))).toBe(DEFAULT_TURN_END_SILENCE_MS);
  });

  it("is each choice's pause, short and long either side of normal", () => {
    expect(callTurnEndSilenceMs(withPause("short"))).toBe(500);
    expect(callTurnEndSilenceMs(withPause("normal"))).toBe(1000);
    expect(callTurnEndSilenceMs(withPause("long"))).toBe(2000);
    // A hand-edited value the schema would refuse is no choice.
    expect(callTurnEndSilenceMs(withPause("toString"))).toBe(DEFAULT_TURN_END_SILENCE_MS);
  });

  it("is stored only as one of the choices", () => {
    for (const pause of Object.keys(CALL_TURN_PAUSES)) {
      expect(AgentDefaultsSchema.safeParse({ callTurnPause: pause }).success, pause).toBe(true);
    }
    expect(AgentDefaultsSchema.safeParse({ callTurnPause: "medium" }).success).toBe(false);
    expect(AgentDefaultsSchema.safeParse({ callTurnPause: 1500 }).success).toBe(false);
  });
});
