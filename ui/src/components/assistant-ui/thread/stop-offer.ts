/**
 * Whether the chat offers Stop, decided here and nowhere else: the Stop button is drawn from it (`SendOrCancel`), and
 * Esc in the message box stops a reply only while it holds (`ComposerTextInput`).
 */
import { useEffect, useState } from "react";
import { useAuiState } from "@assistant-ui/store";
import { useChatComposer, useChatIsCompacting, useChatRemoteReplyWaiting } from "@/components/assistant-ui/AgentRuntimeProvider";
import { isCompactionRequestText } from "@/components/chat/CompactionRunningIndicator";
import { useChatCooldownWait } from "@/components/chat/WaitingForResetNotice";

/** How long a message with no reply under it counts as one whose reply is on its way. */
const USER_TAIL_GRACE_MS = 15_000;

export interface StopOffer {
  /** A reply runs, or is on its way: a message sent now joins the queue. */
  replyRunning: boolean;
  /** Stop is on screen. During a compaction it is there too, disabled. */
  stopOffered: boolean;
}

export function useStopOffer(): StopOffer {
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);
  // thread.isRunning is the assistant-ui auto-status signal driven by
  // useExternalStoreRuntime's isRunning, which only flips true after the
  // server's WS `run-adopted` event lands. On mobile or after a WS bounce
  // there's a visible gap where the user has sent, the dots are showing
  // (because useChatSync injects a streaming placeholder), but Stop is not
  // reachable. Cover that gap with two fallbacks: an empty-content
  // assistant message at the tail (the placeholder), or a user message at
  // the tail (sent but no placeholder yet).
  //
  // The user-message-tail case is bounded by a short grace window
  // (USER_TAIL_GRACE_MS). Without that window we treated ANY chat ending
  // on a user message as "still running" — including aborted replies,
  // dropped WS runs, and reloaded stale sessions. The Stop button then
  // stuck forever and the Send button morphed into the queue chip.
  const tailIsAssistantInflight = useAuiState((s) => {
    const msgs = s.thread.messages;
    if (msgs.length === 0) return false;
    const last = msgs[msgs.length - 1];
    if (last?.role !== "assistant") return false;
    if (last.status?.type === "running") return true;
    const c = last.content as unknown;
    if (Array.isArray(c) && c.length === 0) return true;
    if (typeof c === "string" && c.length === 0) return true;
    return false;
  });
  const lastUserTailAt = useAuiState((s) => {
    const msgs = s.thread.messages;
    if (msgs.length === 0) return null;
    const last = msgs[msgs.length - 1];
    if (last?.role !== "user") return null;
    // A `/compact` is a command, not a message a reply is coming to: nothing answers it but the compaction's own card
    // (the echo draws nothing). Taken for one, it kept the chat reading "a reply is on its way" for the grace window
    // after the compaction ended: Stop offered with nothing to stop, and the send button saying "Add to queue".
    const content = last.content as unknown;
    const words = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((part) => (part as { type?: string; text?: string }).type === "text" ? (part as { text?: string }).text ?? "" : "").join("")
        : "";
    if (isCompactionRequestText(words)) return null;
    const ca = (last as { createdAt?: unknown }).createdAt;
    if (ca instanceof Date) return ca.getTime();
    if (typeof ca === "number") return ca;
    if (typeof ca === "string") {
      const t = Date.parse(ca);
      return Number.isNaN(t) ? null : t;
    }
    return null;
  });
  const [userTailWindowActive, setUserTailWindowActive] = useState(false);
  useEffect(() => {
    if (lastUserTailAt == null) { setUserTailWindowActive(false); return; }
    const remaining = USER_TAIL_GRACE_MS - (Date.now() - lastUserTailAt);
    if (remaining <= 0) { setUserTailWindowActive(false); return; }
    setUserTailWindowActive(true);
    const timer = setTimeout(() => setUserTailWindowActive(false), remaining);
    return () => clearTimeout(timer);
  }, [lastUserTailAt]);
  // A stopped message has no reply on its way, though it is still the last one. A run that starts after all brings
  // Stop back by itself: it is read from the run, not from this window.
  const { stoppedSinceSend } = useChatComposer();
  const replyRunning = threadIsRunning || tailIsAssistantInflight || (userTailWindowActive && !stoppedSinceSend);
  // A chat waiting on another installation or waiting for an account reset has
  // no active run, so Stop is offered from the wait itself.
  const waitingForRemoteReply = useChatRemoteReplyWaiting() !== null;
  const waitingForReset = useChatCooldownWait() !== null;
  // Stop only where the runtime can stop something. A runtime with no cancel (an Inbox entry, whose replies are
  // answers, not runs) would draw a Stop that does nothing for the 15 s after each send.
  const canCancel = useAuiState((s) => s.thread.capabilities?.cancel !== false);
  // A compaction shows the same disabled Stop, "Compacting", whether or not a turn runs with it: a `/compact`
  // sent from here and an announced episode make no running reply.
  const isCompacting = useChatIsCompacting();
  const stopOffered = ((replyRunning || waitingForRemoteReply || waitingForReset) && canCancel) || isCompacting;
  return { replyRunning, stopOffered };
}
