import { useCallback, useSyncExternalStore } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway } from "@/gateway/hooks";
import { patchCachedUiPrefs } from "@/gateway/uiPrefsCache";
import {
  CHAT_TEXT_SIZE_PREFS_KEY,
  getChatTextSize,
  readUnsentChatTextSize,
  showChatTextSize,
  subscribeChatTextSize,
  writeUnsentChatTextSize,
  type ChatTextSize,
} from "@/lib/chat-text-size";

/** Per-tab id sent with every write, so the tab can tell its own echo apart (`ChatTextSizeSync`). */
export const CHAT_TEXT_SIZE_SOURCE_ID = (() => {
  try {
    return crypto.randomUUID();
  } catch {
    return `chat-text-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  }
})();

/**
 * Writes `size` to the instance's ui.prefs, Default included as a choice ("default", not no value). Until the instance
 * takes it, it is marked as unsent in this browser, so a write that fails (offline, a dropped connection, a tab closed
 * mid-write) is sent again when `ChatTextSizeSync` next connects, rather than lost to the instance's older value.
 */
export function sendChatTextSize(gateway: GatewayClient, size: ChatTextSize): void {
  writeUnsentChatTextSize(size);
  patchCachedUiPrefs(gateway, { [CHAT_TEXT_SIZE_PREFS_KEY]: size });
  const taken = (answer: { ok?: boolean } | undefined) => {
    if (answer?.ok && readUnsentChatTextSize() === size) writeUnsentChatTextSize(null);
  };
  try {
    void gateway
      .request("ui.prefs.set", { prefs: { [CHAT_TEXT_SIZE_PREFS_KEY]: size }, sourceId: CHAT_TEXT_SIZE_SOURCE_ID })
      .then(taken, () => {});
  } catch {
    /* not connected: sent when the instance is back */
  }
}

/**
 * The chat's text size and the way to change it (`lib/chat-text-size.ts`). The change shows at once in this tab and is
 * written to the instance's ui.prefs, optimistically, as the status corner's widgets are (`useShellCorner`).
 */
export function useChatTextSize(): [ChatTextSize, (size: ChatTextSize) => void] {
  const gateway = useGateway();
  const size = useSyncExternalStore(subscribeChatTextSize, getChatTextSize, getChatTextSize);
  const choose = useCallback(
    (next: ChatTextSize) => {
      showChatTextSize(next);
      sendChatTextSize(gateway, next);
    },
    [gateway],
  );
  return [size, choose];
}
