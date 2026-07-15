import { describe, expect, it } from "vitest";

import { defaultVoiceSettings } from "@/contexts/VoiceSettingsContext";

describe("voice settings defaults", () => {
  it("enables recorder Auto-submit by default", () => {
    expect(defaultVoiceSettings.autoSubmitEnabled).toBe(true);
  });
});
