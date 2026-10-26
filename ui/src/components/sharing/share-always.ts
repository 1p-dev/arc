import type { ShareChatWakeState } from "./share-sends-types";

/** Whether this sender's arrivals in this share may start turns in this chat (finding 11). */
export function alwaysOnFor(wake: ShareChatWakeState, shareId: string, senderKey: string): boolean {
  return wake.alwaysFor.some((row) => row.shareId === shareId && row.senderKey === senderKey);
}
