export const AUTO_SUBMIT_SENSITIVITY_OPTIONS = [
  {
    id: "patient",
    label: "Patient",
    silenceMs: 1_800,
    waitLabel: "1.8 sec",
    description: "Waits through longer thinking pauses before sending.",
  },
  {
    id: "balanced",
    label: "Balanced",
    silenceMs: 1_100,
    waitLabel: "1.1 sec",
    description: "Allows a natural pause without making Auto feel slow.",
  },
  {
    id: "quick",
    label: "Quick",
    silenceMs: 700,
    waitLabel: "0.7 sec",
    description: "Sends promptly after short pauses in speech.",
  },
] as const;

export type AutoSubmitSensitivity = typeof AUTO_SUBMIT_SENSITIVITY_OPTIONS[number]["id"];

export const DEFAULT_AUTO_SUBMIT_SENSITIVITY: AutoSubmitSensitivity = "balanced";

export function isAutoSubmitSensitivity(value: unknown): value is AutoSubmitSensitivity {
  return AUTO_SUBMIT_SENSITIVITY_OPTIONS.some((option) => option.id === value);
}

export function getAutoSubmitSilenceMs(sensitivity: AutoSubmitSensitivity): number {
  return AUTO_SUBMIT_SENSITIVITY_OPTIONS.find((option) => option.id === sensitivity)?.silenceMs
    ?? AUTO_SUBMIT_SENSITIVITY_OPTIONS[1].silenceMs;
}
