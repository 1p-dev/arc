import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const voiceSetupSkill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/voice-setup/SKILL.md"),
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

describe("voice setup skill", () => {
  it("recommends ElevenLabs while retaining OpenAI", () => {
    expect(voiceSetupSkill).toContain("**ElevenLabs (recommended)**");
    expect(voiceSetupSkill).toContain("**OpenAI**");
  });

  it("preselects permanent provider-specific storage for voice API keys", () => {
    expect(voiceSetupSkill).toContain('"name": "voice-<provider>-api-key"');
    expect(voiceSetupSkill).toContain('"kind": "api-key"');
    expect(voiceSetupSkill).toContain('"default": true');
    expect(voiceSetupSkill).toContain("accepts only a permanent native vault reference");
  });

  it("keeps the credential contract in voice-setup", () => {
    expect(audioRespondSkill).toContain("Load `voice-setup`");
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
    expect(voiceSetupSkill).toContain('voice_setup(action: "get_voice"');
    expect(voiceSetupSkill).toContain('voice_setup(action: "get_account")');
  });
});
