import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * Whether the operator has seen a take-on card's text before its Once can be pressed (A-1127-14, the Arc lead,
 * 27 Nov 2026): on the chat's card (`ExecApprovalCard.tsx`) and in the operator inbox (`OperatorInbox.tsx`) alike.
 */

/** How long a take-on card's command is open before its approve can be pressed. */
const OPEN_COMMAND_SEEN_MS = 1_500;

/** Whether a scroll box shows its last line: nothing more below what is visible. */
function scrolledToEnd(box: HTMLElement | null): boolean {
  if (!box) return false;
  // A couple of pixels' grace for fractional scroll positions under zoom.
  return box.scrollTop + box.clientHeight >= box.scrollHeight - 2;
}

/**
 * Whether the operator has seen a take-on card's command: it has been open for
 * OPEN_COMMAND_SEEN_MS, and its box, when it overflows, has been scrolled to
 * its end. Not gated, it is seen at once. One timer, armed only for a gated
 * card.
 */
export function useCommandSeen(gated: boolean) {
  const boxRef = useRef<HTMLParagraphElement>(null);
  const [momentPassed, setMomentPassed] = useState(false);
  const [reachedEnd, setReachedEnd] = useState(false);
  useEffect(() => {
    if (!gated) return;
    const timer = window.setTimeout(() => {
      setMomentPassed(true);
      // A box that does not overflow is at its end already.
      if (scrolledToEnd(boxRef.current)) setReachedEnd(true);
    }, OPEN_COMMAND_SEEN_MS);
    return () => window.clearTimeout(timer);
  }, [gated]);
  const onScroll = () => {
    if (scrolledToEnd(boxRef.current)) setReachedEnd(true);
  };
  return { boxRef, onScroll, momentPassed, seen: !gated || (momentPassed && reachedEnd) };
}

/** The hook as a wrapper, for a list that draws many approvals in one component (the inbox). */
export function CommandSeenGate({
  gated,
  children,
}: {
  gated: boolean;
  children: (seen: ReturnType<typeof useCommandSeen>) => ReactNode;
}) {
  const seen = useCommandSeen(gated);
  return <>{children(seen)}</>;
}
