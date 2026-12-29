/**
 * A queued message on its way into the chat keeps its queue row until its bubble is there.
 *
 * As the message joins, the runtime sends the bubble and then the queue without it. A bubble with no transcript number
 * is held until the page has read the chat again, about 300 ms later (useChatSync.ts), so for that long the message was
 * nowhere to be seen. Only a message whose bubble is being held keeps its row: one that was removed or cancelled goes
 * at once.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RawChatMessage } from "@/lib/message-converter";
import type { QueueSnapshot, ServerComposerQueueItem } from "@/lib/server-composer-queue";

/** A bubble that has not landed by now is not coming under this id. */
export const LONGEST_JOIN_MS = 2000;

/**
 * The queue's rows with the joining ones first. A message the server lists again has the server's row, so no message
 * shows twice.
 */
export function withJoiningRows(
  joining: readonly ServerComposerQueueItem[],
  queued: readonly ServerComposerQueueItem[],
): ServerComposerQueueItem[] {
  const listed = new Set(queued.map((item) => item.idempotencyKey));
  return [...joining.filter((item) => !listed.has(item.idempotencyKey)), ...queued];
}

/** The joining rows whose bubble has not landed. The same array for none, so a row landing elsewhere changes nothing. */
const NONE: readonly ServerComposerQueueItem[] = [];
export function stillJoining(
  joining: readonly ServerComposerQueueItem[],
  landed: (id: string) => boolean,
): readonly ServerComposerQueueItem[] {
  const left = joining.filter((item) => !landed(item.idempotencyKey));
  return left.length === 0 ? NONE : left.length === joining.length ? joining : left;
}

/**
 * Whether `@assistant-ui/store` already holds the converted bubble for a queued message's `idempotencyKey`.
 * Matches `message-converter.ts`'s `msg-client-<encoded>` id (and any `~` deduplication suffix).
 */
export function hasThreadBubble(messages: readonly { id?: string }[], clientId: string): boolean {
  const prefix = `msg-client-${encodeURIComponent(clientId)}`;
  return messages.some((message) => message.id === prefix || (message.id !== undefined && message.id.startsWith(`${prefix}~`)));
}

export function useJoiningQueueRows(sessionKey: string | null | undefined) {
  const [joining, setJoining] = useState<ServerComposerQueueItem[]>([]);
  const held = useRef(new Set<string>());

  useEffect(() => {
    held.current.clear();
    setJoining([]);
  }, [sessionKey]);

  useEffect(() => {
    if (joining.length === 0) return;
    const timer = window.setTimeout(() => {
      held.current.clear();
      setJoining([]);
    }, LONGEST_JOIN_MS);
    return () => window.clearTimeout(timer);
  }, [joining]);

  /** A pushed bubble is waiting for the chat to be read again. */
  const bubbleHeld = useCallback((message: RawChatMessage) => {
    for (const id of [message.clientId, ...(message.coveredClientIds ?? [])]) if (id) held.current.add(id);
  }, []);

  /**
   * The queue changed: what left it while its bubble is held (or just landed in the transcript before the thread's
   * store has published it) is joining.
   */
  const queueChanged = useCallback(
    (before: QueueSnapshot, after: QueueSnapshot, alreadyLanded?: (id: string) => boolean) => {
      const listed = new Set(after.items.map((item) => item.idempotencyKey));
      const left = before.items.filter(
        (item) =>
          item.kind === "message" &&
          !listed.has(item.idempotencyKey) &&
          (held.current.has(item.idempotencyKey) || alreadyLanded?.(item.idempotencyKey) === true),
      );
      if (left.length === 0) return;
      setJoining((current) => [
        ...current.filter((item) => !listed.has(item.idempotencyKey)),
        // It is the reply's now: nothing to edit, move or take back.
        ...left.map((item) => ({ ...item, state: "read" as const, agentRead: true, editable: false, cancellable: false })),
      ]);
    },
    [],
  );

  return { joining, bubbleHeld, queueChanged };
}
