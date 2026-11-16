import { useEffect, useRef } from "react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { invalidateUiPrefsCache, loadUiPrefs } from "@/gateway/uiPrefsCache";
import { CHAT_TEXT_SIZE_SOURCE_ID, sendChatTextSize } from "@/hooks/useChatTextSize";
import {
  CHAT_TEXT_SIZE_PREFS_KEY,
  getChatTextSize,
  readChatTextSize,
  readUnsentChatTextSize,
  showChatTextSize,
  writeUnsentChatTextSize,
} from "@/lib/chat-text-size";

/**
 * Keeps this tab's text size the server's: read once connected (and again after a reconnect, when a change may have
 * been missed), and adopted from `ui.prefs.updated` when another tab, device or agent changes it. A size this browser
 * chose that the instance never took (a write made offline or one that failed) is newer, so it is sent instead of
 * read; an instance that holds no choice leaves this browser's as it is. Mounted once, by the app, so every chat
 * follows; it draws nothing.
 */
export function ChatTextSizeSync() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const previousStatus = useRef<string | null>(null);

  useEffect(
    () =>
      gateway.on("ui.prefs.updated", (raw: unknown) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        const event = raw as { prefs?: unknown; sourceId?: unknown };
        const prefs = event.prefs;
        if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return;
        if (event.sourceId === CHAT_TEXT_SIZE_SOURCE_ID || !(CHAT_TEXT_SIZE_PREFS_KEY in prefs)) return;
        showChatTextSize(readChatTextSize((prefs as Record<string, unknown>)[CHAT_TEXT_SIZE_PREFS_KEY]));
      }),
    [gateway],
  );

  useEffect(() => {
    const previous = previousStatus.current;
    previousStatus.current = status;
    if (status !== "connected") return;
    const reconnected = previous !== null && previous !== "connected";
    if (reconnected) invalidateUiPrefsCache(gateway);
    let cancelled = false;
    const unsent = readUnsentChatTextSize();
    if (unsent !== null) {
      if (unsent === getChatTextSize()) {
        sendChatTextSize(gateway, unsent);
        return;
      }
      // This tab shows another size since (one the instance sent): the unsent one is no longer the newest.
      writeUnsentChatTextSize(null);
    }
    // A choice made while the read is in flight is newer than the read, and wins.
    const before = getChatTextSize();
    loadUiPrefs(gateway, { force: reconnected })
      .then((prefs) => {
        if (cancelled || getChatTextSize() !== before) return;
        const stored = prefs[CHAT_TEXT_SIZE_PREFS_KEY];
        // No value: nobody has chosen on this instance, so this browser's size stands.
        if (stored === undefined || stored === null) return;
        showChatTextSize(readChatTextSize(stored));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [gateway, status]);

  return null;
}
