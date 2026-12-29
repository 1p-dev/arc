/**
 * The replies stopped in this chat whose words the transcript may not hold yet (lib/stopped-replies.ts).
 *
 * They are apart from the live reply on purpose: a new run, a send or a read clears that one, and none of these may take
 * the stopped words away. They go when they are saved, when the chat is left, or when its history is rewritten.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RawChatMessage } from "@/lib/message-converter";
import { settleStoppedReplies, type StoppedReply } from "@/lib/stopped-replies";

const NONE: readonly StoppedReply[] = [];

type Kept = { sessionKey: string | null; replies: readonly StoppedReply[] };

export function useStoppedReplies(sessionKey: string | null | undefined) {
  const key = sessionKey ?? null;
  const [kept, setKept] = useState<Kept>({ sessionKey: key, replies: NONE });
  // Read by key, so another chat never draws them, not even for the frame before the effect below.
  const replies = kept.sessionKey === key ? kept.replies : NONE;

  // For a send in the same task as the stop, before the page has drawn again.
  const repliesRef = useRef(replies);
  repliesRef.current = replies;

  useEffect(() => {
    setKept((current) => (current.sessionKey === key ? current : { sessionKey: key, replies: NONE }));
  }, [key]);

  const keep = useCallback((reply: StoppedReply) => {
    repliesRef.current = [...repliesRef.current, reply];
    setKept((current) => ({
      sessionKey: key,
      replies: [...(current.sessionKey === key ? current.replies : NONE), reply],
    }));
  }, [key]);

  const forget = useCallback(() => {
    repliesRef.current = NONE;
    setKept((current) => (current.replies.length === 0 ? current : { ...current, replies: NONE }));
  }, []);

  const settle = useCallback((rows: readonly RawChatMessage[]) => {
    setKept((current) => {
      if (current.sessionKey !== key) return current;
      const next = settleStoppedReplies(rows, current.replies);
      return next === current.replies ? current : { ...current, replies: next };
    });
  }, [key]);

  return { replies, repliesRef, keep, forget, settle };
}
