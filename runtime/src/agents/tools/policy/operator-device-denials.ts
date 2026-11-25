/**
 * Why a turn may not reach the operator's paired devices: the vocabulary, on
 * its own so a store or a wire check can name it without the decider's
 * imports. The decider and what each reason means: `operator-devices.ts`.
 */
export const OPERATOR_DEVICE_DENIALS = [
  "hosted-chat",
  "not-local-agent",
  "passed-on",
  "phone-caller",
  "channel-stranger",
  "outside-entry",
  "shared-chat",
  "harness-session",
] as const;

export type OperatorDeviceDenial = (typeof OPERATOR_DEVICE_DENIALS)[number];

export function isOperatorDeviceDenial(value: unknown): value is OperatorDeviceDenial {
  return typeof value === "string" && (OPERATOR_DEVICE_DENIALS as readonly string[]).includes(value);
}
