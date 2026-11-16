/**
 * An agent's own voice takes its voice off the Voice Models lists, and "Follow
 * the voice lists" hands it back (Frank, 2026-11-16: Microsoft first on Speech,
 * and calls still spoke with the agent's own ElevenLabs voice). Following the
 * lists clears the provider, voice and model pins, on disk, and keeps what is
 * not a provider choice.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "./config.js";
import { followVoiceLists, hasOwnSpeakingVoice, hasOwnVoice, staleOnProviderChange } from "./own-voice.js";

let root: string;
const previous = { state: process.env.PLAYER_ONE_STATE_DIR, config: process.env.PLAYER_ONE_CONFIG_PATH };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "player-one-own-voice-"));
  process.env.PLAYER_ONE_STATE_DIR = root;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  writeFileSync(
    path.join(root, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "support", workspace: path.join(root, "ws-support") }] } }),
    "utf8",
  );
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_STATE_DIR", previous.state],
    ["PLAYER_ONE_CONFIG_PATH", previous.config],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe("an agent's own voice", () => {
  it("is any stored provider, voice or model pin, and not speed, language or Fast voice", () => {
    expect(hasOwnVoice(null)).toBe(false);
    expect(hasOwnVoice({ ttsSpeed: 1.1, sttLanguage: "en", realtimeMode: true, ttsInstructions: "warm" })).toBe(false);
    for (const own of [
      { ttsProvider: "elevenlabs" },
      { ttsVoiceId: "h8eW5xfRUGVJrZhAFxqK" },
      { ttsModel: "eleven_v4" },
      { sttProvider: "elevenlabs" },
      { sttModel: "scribe_v2_realtime" },
    ]) {
      expect(hasOwnVoice(own), JSON.stringify(own)).toBe(true);
    }
    expect(hasOwnVoice({ ttsProvider: "  " })).toBe(false);
    // A speaking voice is the speech settings alone: what its calls listen with sits beside it (voice routing phase 3).
    expect(hasOwnSpeakingVoice({ sttProvider: "elevenlabs", sttModel: "scribe_v2_realtime" })).toBe(false);
    expect(hasOwnSpeakingVoice({ ttsModel: "eleven_v4" })).toBe(true);
  });

  it("is cleared by following the lists, on disk, keeping speed, language, instructions, Fast voice and Realtime with", () => {
    setAgentVoiceConfig("support", {
      ttsProvider: "elevenlabs",
      ttsVoiceId: "h8eW5xfRUGVJrZhAFxqK",
      ttsVoiceName: "Isla",
      ttsModel: "eleven_v4",
      narrationModel: "eleven_v4",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
      ttsSpeed: 1.2,
      sttLanguage: "en",
      ttsInstructions: "warm",
      realtimeMode: false,
      narrationStability: 0.5,
      realtimeProvider: "xai",
      realtimeVoice: "rex",
    });

    const followed = followVoiceLists("support");

    expect(hasOwnVoice(followed)).toBe(false);
    const { updatedAt: _stamp, ...onDisk } = getAgentVoiceConfig("support") ?? {};
    expect(onDisk).toEqual({
      ttsSpeed: 1.2,
      sttLanguage: "en",
      ttsInstructions: "warm",
      realtimeMode: false,
      narrationStability: 0.5,
      // Realtime with is no list's choice: the Realtime list is the only one it outranks.
      realtimeProvider: "xai",
      realtimeVoice: "rex",
    });
  });

  it("can be cleared again, and from an agent that never had a voice, without error", () => {
    expect(hasOwnVoice(followVoiceLists("support"))).toBe(false);
    expect(hasOwnVoice(followVoiceLists("support"))).toBe(false);
  });
});

// Frank, 2026-11-16: "how do i select grok for using voice": choosing a voice on another provider in the Voice settings
// must not carry the old provider's model picks to the new one.
describe("a voice moved to another provider", () => {
  it("drops the speech and narration models and the voice's name stored for the provider it leaves", () => {
    const stored = {
      ttsProvider: "elevenlabs",
      ttsModel: "eleven_v4",
      narrationModel: "eleven_v4",
      ttsVoiceName: "Isla",
      sttProvider: "elevenlabs",
      sttModel: "scribe_v2_realtime",
    };
    expect(staleOnProviderChange(stored, { ttsProvider: "xai", ttsVoiceId: "eve", sttProvider: "xai" })).toEqual([
      "ttsModel",
      "narrationModel",
      "ttsVoiceName",
      "sttModel",
    ]);
    // A field the patch names is kept, one it leaves empty is not, and nothing goes when the provider stays.
    expect(staleOnProviderChange(stored, { ttsProvider: "xai", ttsVoiceId: "eve", ttsVoiceName: "Eve" })).toEqual([
      "ttsModel",
      "narrationModel",
    ]);
    expect(staleOnProviderChange(stored, { ttsProvider: "xai", ttsVoiceId: "" })).toEqual([
      "ttsVoiceId",
      "ttsModel",
      "narrationModel",
      "ttsVoiceName",
    ]);
    expect(staleOnProviderChange(stored, { ttsProvider: "ElevenLabs", ttsVoiceId: "other" })).toEqual([]);
    expect(staleOnProviderChange(null, { ttsProvider: "xai" })).toEqual([]);
  });

  it("drops the Realtime with voice when Realtime with names another provider, unless the patch names one", () => {
    const stored = { realtimeProvider: "openai", realtimeVoice: "cedar" };
    expect(staleOnProviderChange(stored, { realtimeProvider: "xai" })).toEqual(["realtimeVoice"]);
    expect(staleOnProviderChange(stored, { realtimeProvider: "xai", realtimeVoice: "rex" })).toEqual([]);
    expect(staleOnProviderChange(stored, { realtimeProvider: "OpenAI" })).toEqual([]);
  });

  it("drops a model stored with no provider when its inferred provider is left, and keeps listening, which no longer follows", () => {
    // An ElevenLabs model and voice with no provider stored: the catalogue says whose they are.
    const stored = { ttsModel: "eleven_v4", ttsVoiceId: "isla-id", sttModel: "scribe_v2_realtime" };
    // The listening model is ElevenLabs' own, and a call listens with it whatever it speaks on (voice routing phase 3).
    expect(staleOnProviderChange(stored, { ttsProvider: "openai", ttsVoiceId: "cedar" }, "elevenlabs")).toEqual([
      "ttsModel",
      "narrationModel",
      "ttsVoiceName",
    ]);
    // Moving the listening itself still leaves the model behind.
    expect(staleOnProviderChange(stored, { ttsProvider: "openai", sttProvider: "openai" }, "elevenlabs")).toContain(
      "sttModel",
    );
    // On the provider it was already on, nothing goes; with nothing inferred, nothing is known to move.
    expect(staleOnProviderChange(stored, { ttsProvider: "elevenlabs", ttsVoiceId: "other" }, "elevenlabs")).toEqual([]);
    expect(staleOnProviderChange(stored, { ttsProvider: "openai", ttsVoiceId: "cedar" })).toEqual([]);
    // Listening on a provider of its own stays where it is when only the speaking moves.
    expect(
      staleOnProviderChange(
        { ...stored, sttProvider: "elevenlabs" },
        { ttsProvider: "openai", ttsVoiceId: "cedar" },
        "elevenlabs",
      ),
    ).toEqual(["ttsModel", "narrationModel", "ttsVoiceName"]);
  });
});
