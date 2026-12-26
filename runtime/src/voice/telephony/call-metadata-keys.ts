/**
 * The fields of a voice session's metadata that the runtime's own phone code writes: the line, the numbers, the
 * provider's control URL, the PIN state, the holding chat and the last spoken reply. No import, so the session
 * registry can read it without loading the phone code.
 */
export const TELEPHONY_CALL_METADATA_KEYS: ReadonlySet<string> = new Set([
  "lineId",
  "provider",
  "direction",
  "from",
  "to",
  "controlUrl",
  "callToken",
  "providerGreeted",
  "ownerAuthority",
  "ownerNumber",
  "pinArmed",
  "holdingTargetSessionKey",
  "holdingFromSessionKey",
  "lastPinCheckUserMessageCount",
  "lastPinCheckOutcomeText",
  "lastReplyText",
]);

/**
 * The metadata a client's start stores. With none sent, the live record's stays as it is. With some, the client's
 * own fields are kept and every phone field comes from the live record (or is left out), read at the moment of the
 * write.
 */
export function clientStartMetadata(
  clientMetadata: Record<string, unknown> | undefined,
  live: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!clientMetadata) {
    return live;
  }
  const merged = [
    ...Object.entries(clientMetadata).filter(([key]) => !TELEPHONY_CALL_METADATA_KEYS.has(key)),
    ...Object.entries(live ?? {}).filter(([key]) => TELEPHONY_CALL_METADATA_KEYS.has(key)),
  ];
  return merged.length > 0 ? Object.fromEntries(merged) : undefined;
}
