import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const voiceSetupSkill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/voice-router/SKILL.md"),
  "utf-8",
);
const audioRespondSkill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/audio-respond/SKILL.md"),
  "utf-8",
);
const voiceoverSkill = readFileSync(join(__dirname, "../../runtime/assets/skills/voiceover/SKILL.md"), "utf-8");
const mediaRouterSkill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/media-production-router/SKILL.md"),
  "utf-8",
);

describe("voice router skill, which replaced voice-setup", () => {
  it("recommends ElevenLabs while retaining OpenAI", () => {
    expect(voiceSetupSkill).toContain("**ElevenLabs (recommended)**");
    expect(voiceSetupSkill).toContain("**OpenAI**");
  });

  it("keeps no voice key store and connects the provider on its one connection", () => {
    // Phase 6 retired the voice key store and `voice_setup`'s `save_credential`.
    expect(voiceSetupSkill).toContain("There is no voice key step and no voice key store");
    expect(voiceSetupSkill).not.toContain("save_credential");
    expect(voiceSetupSkill).not.toContain("voice-<provider>-api-key");
    // The key goes through a vault field and `providers(connect)`, never ordinary chat.
    expect(voiceSetupSkill).toContain("Never ask the user to paste an API key into ordinary chat.");
    expect(voiceSetupSkill).toContain("one required `VaultField`");
    expect(voiceSetupSkill).toContain('providers(action: "connect", provider: "<provider>", credentialRef: <native vault reference>)');
  });

  it("keeps the credential contract in voice-router", () => {
    expect(audioRespondSkill).toContain("Load `voice-router`");
    expect(audioRespondSkill).not.toContain('type: "secret"');
  });

  it("teaches the narration route in voiceover and points at the provider's guide instead of copying it", () => {
    expect(voiceoverSkill).toMatch(/^name: voiceover$/m);
    // Loaded on demand: audio-respond is force-loaded in Speak back and stays lean.
    expect(voiceoverSkill).toMatch(/^tier: deferred$/m);
    expect(voiceoverSkill).toContain('model: "narration"');
    expect(voiceoverSkill).toContain("https://elevenlabs.io/docs/overview/capabilities/text-to-speech/best-practices.md");
    expect(voiceoverSkill).toContain('save_memory({ skill: "voiceover", lesson })');
    // A free-form tag that left audible gaps in a live test; never taught.
    expect(voiceoverSkill).not.toContain("[emphasized]");
    expect(audioRespondSkill).toContain("load `voiceover`");
    expect(audioRespondSkill).not.toContain("prompting/eleven-v3");
    expect(audioRespondSkill).not.toMatch(/Long-form narration/);
    expect(mediaRouterSkill).toContain("| `voiceover` |");
    expect(voiceSetupSkill).toContain("narrationModel");
    expect(voiceSetupSkill).toContain("`voices` with `voiceId` shows a voice's verified languages");
    expect(voiceSetupSkill).toContain("`account` the ElevenLabs plan and characters left");
  });
});
