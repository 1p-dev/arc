import { describe, expect, it } from "vitest";

import { defaultVoiceSettings } from "@/contexts/VoiceSettingsContext";

describe("voice settings defaults", () => {
  it("enables recorder Auto-submit by default", () => {
    expect(defaultVoiceSettings.autoSubmitEnabled).toBe(true);
    expect(defaultVoiceSettings.autoSubmitSensitivity).toBe("balanced");
  });

  it("leaves hands-free re-listening off until the user selects it", () => {
    expect(defaultVoiceSettings.continueListeningEnabled).toBe(false);
  });
});
