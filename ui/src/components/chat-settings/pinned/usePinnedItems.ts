import { useCallback, useEffect, useRef, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { lastSeen } from "../last-seen";
import type { PinnedList, PinnedTrigger, PinsChangeAnswer } from "./pins-answer";
import { addPinned, listPinned, removePinned, updatePinnedTriggers } from "./pins-api";

export type PinnedLoad =
  | { status: "loading" }
  | { status: "failed" }
  /** The runtime holds no record of this chat yet (a chat with no first message), or refused the read. */
  | { status: "unavailable" }
  | { status: "ready"; list: PinnedList };

/** The list each chat last showed, so its pages open on it while they read it again. */
const LAST_LIST = lastSeen<PinnedList>();

/**
 * A chat's pinned items for the tab: the one read (`pins.list`) when the tab opens, and adds and removes through
 * `pins.add` and `pins.remove`. Each change answers with the items as they now stand, which replace the list, so
 * what shows is what the runtime holds; a refused change reads the list again, since the agent may have changed it.
 * One change at a time: the controls wait while one is in flight.
 */
export function usePinnedItems(sessionKey: string) {
  const gateway = useGateway();
  const [load, setLoad] = useState<PinnedLoad>(() => {
    const list = LAST_LIST.get(sessionKey);
    return list ? { status: "ready", list } : { status: "loading" };
  });
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const read = useCallback(async () => {
    try {
      const answer = await listPinned(gateway, sessionKey);
      if (!alive.current) return;
      setLoad(answer.ok ? { status: "ready", list: answer.list } : { status: "unavailable" });
    } catch {
      // A list already on screen stays when a read again fails; only a first read that fails says so.
      if (alive.current) setLoad((current) => (current.status === "ready" ? current : { status: "failed" }));
    }
  }, [gateway, sessionKey]);

  useEffect(() => {
    void read();
  }, [read]);

  useEffect(() => {
    if (load.status === "ready") LAST_LIST.set(sessionKey, load.list);
  }, [load, sessionKey]);

  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    void read();
  }, [read]);

  const apply = useCallback(
    async (run: () => Promise<PinsChangeAnswer>): Promise<PinsChangeAnswer> => {
      setBusy(true);
      try {
        const answer = await run();
        if (!alive.current) return answer;
        if (answer.ok) {
          setLoad((current) =>
            current.status === "ready" ? { status: "ready", list: { ...current.list, ...answer.state } } : current,
          );
        } else {
          // The list may have changed under the tab (the agent removed the item, say): read it again, quietly.
          void read();
        }
        return answer;
      } finally {
        if (alive.current) setBusy(false);
      }
    },
    [read],
  );

  const add = useCallback(
    (kind: "file" | "text", value: string, triggers?: readonly PinnedTrigger[]) =>
      apply(() => addPinned(gateway, sessionKey, kind, value, triggers)),
    [apply, gateway, sessionKey],
  );

  const setTriggers = useCallback(
    (id: string, triggers: readonly PinnedTrigger[]) =>
      apply(() => updatePinnedTriggers(gateway, sessionKey, id, triggers)),
    [apply, gateway, sessionKey],
  );

  const remove = useCallback(
    (id: string) => apply(() => removePinned(gateway, sessionKey, id)),
    [apply, gateway, sessionKey],
  );

  return { load, busy, retry, add, setTriggers, remove };
}
