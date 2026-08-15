import { useCallback, useRef, useState } from "react";

/**
 * The chat runtime key and its chat-start freeze, extracted from Index so the
 * release timing is unit-testable.
 *
 * The runtime key remounts ChatArtifactWorkspace when the agent or session
 * changes. While a chat (text or voice) is mid-start from the current page
 * mount, the key is FROZEN at its pre-navigate value so the `/` ->
 * `/chat/<key>` URL flip does not remount the chat subtree (which would wipe
 * the optimistic message, or kill the VoiceOrb mid-call).
 *
 * Both releases of the freeze run at RENDER time (the ui/AGENTS.md
 * derived-state idiom), never in effects. An effect-based release lands one
 * commit late: CAW spends a frame holding the old frozen key while every prop
 * already names the destination -- an in-place session swap inside the old
 * runtime, then a second remount, visible since the revisit seed cache as the
 * old chat flashing back before the destination appears (2026-08-14).
 */
export function useChatRuntimeKey({
  sessionKeyFromPath,
  renderSessionKey,
  baseRuntimeKey,
  chatNonce,
}: {
  sessionKeyFromPath: string | null;
  renderSessionKey: string | undefined;
  baseRuntimeKey: string;
  chatNonce: number;
}): {
  runtimeKey: string;
  startedSessionKey: string | null;
  markChatStarted: (sessionKey: string) => void;
  clearFreeze: () => void;
} {
  const [startedSessionKey, setStartedSessionKey] = useState<string | null>(null);
  const [frozenRuntimeKey, setFrozenRuntimeKey] = useState<string | null>(null);
  const runtimeKeyRef = useRef<string>("");

  // Release when the URL names a different session than the one we just
  // started (e.g. clicking a different chat in the sidebar). The destination
  // needs a clean remount IN THE SAME COMMIT as the route change.
  if (
    startedSessionKey &&
    sessionKeyFromPath &&
    sessionKeyFromPath !== startedSessionKey
  ) {
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
  }

  // Any caller of resetChat() bumps chatNonce. The Sidebar's "New chat" button
  // and the topbar logo both go through resetChat() without touching this
  // freeze, so without this the runtimeKey would stay pinned to the prior
  // session's frozen value and CAW would not remount. Render-time for the same
  // single-commit reason as the release above.
  const [freezeReleaseNonce, setFreezeReleaseNonce] = useState(chatNonce);
  if (freezeReleaseNonce !== chatNonce) {
    setFreezeReleaseNonce(chatNonce);
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
  }

  const runtimeKey = frozenRuntimeKey ?? renderSessionKey ?? baseRuntimeKey;
  runtimeKeyRef.current = runtimeKey;

  // Freeze at the CURRENT key (the pre-navigate value): the caller invokes
  // this from the first-send / voice-session-created path, before flipping the
  // URL to the started session.
  const markChatStarted = useCallback((sessionKey: string) => {
    setStartedSessionKey(sessionKey);
    setFrozenRuntimeKey(runtimeKeyRef.current);
  }, []);

  // Explicit release for reset-chat and session -> new-chat navigation.
  const clearFreeze = useCallback(() => {
    setStartedSessionKey(null);
    setFrozenRuntimeKey(null);
  }, []);

  return { runtimeKey, startedSessionKey, markChatStarted, clearFreeze };
}
