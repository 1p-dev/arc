import { describe, expect, it } from "vitest";

import { defaultVoiceSettings } from "@/contexts/VoiceSettingsContext";

describe("voice settings defaults", () => {
  it("leaves recorder Auto-submit off by default", () => {
    expect(defaultVoiceSettings.autoSubmitEnabled).toBe(false);
    expect(defaultVoiceSettings.autoSubmitSensitivity).toBe("balanced");
  });

  it("leaves hands-free re-listening off until the user selects it", () => {
    expect(defaultVoiceSettings.continueListeningEnabled).toBe(false);
  });

  it("uses the browser default microphone until the user selects one", () => {
    expect(defaultVoiceSettings.recordingInputDeviceId).toBe("");
  });
});
