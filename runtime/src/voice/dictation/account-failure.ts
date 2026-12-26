/**
 * Which live transcriber errors mean the provider's account cannot serve
 * (out of credit, over quota, key rejected), so dictation moves to the next
 * live candidate instead of sitting open with nothing transcribed (T-1207).
 *
 * Classified by the provider's error code only, never by its message text.
 * OpenAI reports a broke account per audio item (`credit_balance_exhausted`
 * on `input_audio_transcription.failed`), after the socket has opened, so a
 * connect that succeeded proves nothing about billing.
 */

import { FailoverError, resolveFailoverStatus } from "../../agents/failover-error.js";

export type DictationAccountFailureKind = "credit" | "auth";

const ACCOUNT_FAILURE_CODES: ReadonlyMap<string, DictationAccountFailureKind> = new Map([
  // OpenAI realtime transcription.
  ["credit_balance_exhausted", "credit"],
  ["insufficient_quota", "credit"],
  ["billing_hard_limit_reached", "credit"],
  ["billing_not_active", "credit"],
  ["invalid_api_key", "auth"],
  ["account_deactivated", "auth"],
  // ElevenLabs realtime STT `message_type`.
  ["quota_exceeded", "credit"],
  ["auth_error", "auth"],
]);

export function dictationAccountFailureKind(code: string): DictationAccountFailureKind | undefined {
  return ACCOUNT_FAILURE_CODES.get(code.trim().toLowerCase());
}

/** A plain reason for the operator, e.g. "OpenAI is out of credit". */
export function dictationAccountFailureText(providerName: string, kind: DictationAccountFailureKind): string {
  return kind === "credit" ? `${providerName} is out of credit or quota` : `${providerName} refused its key`;
}

/** The failure as the shared account-failure reporter reads it. It carries Arc's words, never the provider's message. */
export function dictationAccountFailureError(params: {
  provider: string;
  providerName: string;
  profileId: string;
  kind: DictationAccountFailureKind;
}): FailoverError {
  const reason = params.kind === "credit" ? "billing" : "auth";
  return new FailoverError(dictationAccountFailureText(params.providerName, params.kind), {
    reason,
    provider: params.provider,
    profileId: params.profileId,
    status: resolveFailoverStatus(reason),
  });
}
