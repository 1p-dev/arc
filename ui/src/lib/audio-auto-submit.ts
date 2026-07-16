export const AUTO_SUBMIT_SENSITIVITY_OPTIONS = [
  {
    id: "patient",
    label: "Patient",
    silenceMs: 4_000,
    waitLabel: "4 sec",
    description: "Waits through long thinking pauses before sending.",
  },
  {
    id: "balanced",
    label: "Balanced",
    silenceMs: 2_000,
    waitLabel: "2 sec",
    description: "Allows a comfortable pause before sending.",
  },
  {
    id: "quick",
    label: "Quick",
    silenceMs: 1_100,
    waitLabel: "1.1 sec",
    description: "Sends after a short pause in speech.",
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
