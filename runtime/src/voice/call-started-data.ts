/**
 * Single owner of the authenticated starter fields (`startedByOrigin`,
 * `startedByOperatorId`) stored inside a voice `call-started` `mode-change`
 * system entry's `data` payload (`voice/sessions.ts`), shared by the writer,
 * the participation backfill (`sidebar/operator-participation-backfill.ts`),
 * and any future transcript reader.
 */

import { isMessageOrigin, type MessageOrigin } from "../sessions/message-origin.js";

/** Starter fields persisted in `call-started` entry `data`. */
export type VoiceCallStarterData = {
  startedByOrigin: MessageOrigin;
  startedByOperatorId?: string;
};

/**
 * Discriminated parse result for `call-started` starter fields so readers
 * never conflate a genuinely absent legacy field with a malformed or
 * non-operator value (fail closed on anything unrecognized).
 */
export type ParsedVoiceCallStarter =
  | { kind: "absent" }
  | { kind: "operator"; operatorId?: string }
  | { kind: "non-operator"; origin?: MessageOrigin };

/**
 * Pure. Build the starter fields to include in `call-started` `data` from a
 * live voice session record. Always stamps `startedByOrigin` (defaulting to
 * `"phone"` for telephony and `"api"` otherwise, matching `voiceAskOrigin`) so
 * an absent field in a transcript can only come from a legacy pre-T-1214
 * entry. Only emits `startedByOperatorId` when `startedByOrigin === "operator"`
 * and the transport is not telephony.
 */
export function voiceCallStartedStarterData(session: {
  startedByOrigin?: unknown;
  startedByOperatorId?: unknown;
  transport?: unknown;
}): VoiceCallStarterData {
  const transport = typeof session.transport === "string" ? session.transport.trim().toLowerCase() : "";
  const rawOrigin = isMessageOrigin(session.startedByOrigin) ? session.startedByOrigin : undefined;
  const origin: MessageOrigin =
    transport === "telephony" ? (rawOrigin && rawOrigin !== "operator" ? rawOrigin : "phone") : (rawOrigin ?? "api");
  const rawOperatorId = typeof session.startedByOperatorId === "string" ? session.startedByOperatorId.trim() : "";
  const operatorId = origin === "operator" && transport !== "telephony" && rawOperatorId ? rawOperatorId : undefined;
  return {
    startedByOrigin: origin,
    ...(operatorId ? { startedByOperatorId: operatorId } : {}),
  };
}

/**
 * Pure. Read the starter fields from a `call-started` entry's `data` object.
 *
 * - Missing `startedByOrigin` (`undefined`) returns `{ kind: "absent" }` so
 *   callers can distinguish legacy pre-field transcripts.
 * - Any present but unrecognized/malformed `startedByOrigin` returns
 *   `{ kind: "non-operator" }` (fail closed).
 * - `startedByOperatorId` is returned only when `startedByOrigin === "operator"`.
 */
export function readVoiceCallStartedStarter(data: unknown): ParsedVoiceCallStarter {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { kind: "absent" };
  }
  const record = data as Record<string, unknown>;
  const rawOrigin = record.startedByOrigin;
  if (rawOrigin === undefined) {
    return { kind: "absent" };
  }
  if (!isMessageOrigin(rawOrigin)) {
    return { kind: "non-operator" };
  }
  if (rawOrigin !== "operator") {
    return { kind: "non-operator", origin: rawOrigin };
  }
  const rawOperatorId = typeof record.startedByOperatorId === "string" ? record.startedByOperatorId.trim() : "";
  return rawOperatorId ? { kind: "operator", operatorId: rawOperatorId } : { kind: "operator" };
}
