import { useEffect, useRef } from "react";

/**
 * The rule AgentRuntimeProvider applies when the server reports a chat's model
 * pin (chat.activity, a sessions.changed read-back, a sticky fallback
 * promotion), kept apart from the provider so it can be tested on its own and
 * from the context module so the tests that stub that module keep working.
 */

/**
 * Whether a session pin the server reports should replace the picker's model,
 * and with what. `undefined` means leave the picker alone; a value goes to
 * `restoreModel`, which also records it as the pin the gateway confirmed.
 *
 * - The server holds the pin the picker shows: confirm it. A new chat's pick
 *   rides its first message (`sessionOverrides`), which has no patch reply, so
 *   this read-back is the only confirmation it gets; without it the picker
 *   kept treating the session's resolved effort as describing another model
 *   and showed a guess for the whole visit.
 * - First report for a session: restore it only into an empty picker, so a
 *   pick made before history loaded is not overwritten.
 * - After that, a CHANGE of the server's pin wins (sticky fallback promotion,
 *   a switch from another tab or device, an agent's `models switch`), a clear
 *   included: an un-pin made elsewhere used to be dropped.
 * - Except while the picker shows a pick of this tab the server has not
 *   answered for yet (`pickPending`: drafted, queued for the turn boundary, or
 *   in flight): that pick's own reply settles it. A pick that has gone out
 *   with a new chat's first message is no longer pending, so a promotion
 *   during that first run still lands. Left out, a pick that differs from the
 *   last report counts as pending.
 */
export function serverPinToRestore(params: {
  firstForSession: boolean;
  previous: string | null;
  next: string | null;
  shown: string | null;
  pickPending?: boolean;
}): string | null | undefined {
  const { firstForSession, previous, next, shown } = params;
  if (firstForSession) return next && (!shown || next === shown) ? next : undefined;
  if (next === shown) return next !== previous ? next : undefined;
  if (next === previous) return undefined;
  if (shown !== previous && params.pickPending !== false) return undefined;
  return next;
}

/**
 * Apply `serverPinToRestore` whenever the server's pin, the picker's model or
 * the session changes. `isPickPending` reads the context's own record of an
 * unanswered pick at the moment of the report; without it every unconfirmed
 * pick counts as pending.
 */
export function useServerPinSync(params: {
  sessionKey: string | null;
  serverPin: string | null;
  shown: string | null;
  restoreModel: (ref: string | null) => void;
  isPickPending?: () => boolean;
}): void {
  const { sessionKey, serverPin, shown, restoreModel, isPickPending } = params;
  const lastServerPinRef = useRef<{ key: string | null; value: string | null } | null>(null);
  const isPickPendingRef = useRef(isPickPending);
  isPickPendingRef.current = isPickPending;
  useEffect(() => {
    const last = lastServerPinRef.current;
    lastServerPinRef.current = { key: sessionKey, value: serverPin };
    const pending = isPickPendingRef.current;
    const restore = serverPinToRestore({
      firstForSession: !last || last.key !== sessionKey,
      previous: last?.value ?? null,
      next: serverPin,
      shown,
      ...(typeof pending === "function" ? { pickPending: pending() } : {}),
    });
    if (restore !== undefined) restoreModel(restore);
  }, [serverPin, shown, sessionKey, restoreModel]);
}
