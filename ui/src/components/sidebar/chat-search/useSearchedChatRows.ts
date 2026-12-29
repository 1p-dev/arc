import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { rowToSidebarSession, type SidebarSession } from "@/components/sidebar/recent-chats/session-rows";
import { readSidebarRow } from "@/components/sidebar/recent-chats/sidebar-list-reads";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { createThrottledTask } from "@/lib/throttledTask";

/** Messages in the chats shown are gathered this long, then each chat is read once. */
const REREAD_MS = 1_000;

function onPageShownOrHidden(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

interface ReadRows {
  participated: boolean;
  rows: ReadonlyMap<string, SidebarSession>;
}

/**
 * The rows of chats the list has not loaded, as it would give them: what the search found, where a hit carries only a key
 * and a title, and the open helper's parent. Each chat is asked once while it is shown, once the keys stand still
 * (`still`), and again when it changes, when it is shown again or when the connection was lost. A chat the list would not
 * give, or that could not be read, is left out.
 */
export function useSearchedChatRows(keys: readonly string[], still: boolean, participated: boolean): ReadonlyMap<string, SidebarSession> {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  // The event stream sleeps in a hidden tab and may skip messages there, so nothing is read before the tab is shown.
  const shown = useSyncExternalStore(onPageShownOrHidden, () => document.visibilityState !== "hidden");
  const [read, setRead] = useState<ReadRows>({ participated, rows: new Map() });
  // The latest read of each chat, by the view it was made for, so that a slow answer never replaces a newer one.
  const readsRef = useRef<{ participated: boolean; latest: Map<string, number> }>({ participated, latest: new Map() });
  const turnRef = useRef(0);

  const readRow = useCallback((sessionKey: string) => {
    if (readsRef.current.participated !== participated) readsRef.current = { participated, latest: new Map() };
    const { latest } = readsRef.current;
    const turn = (turnRef.current += 1);
    latest.set(sessionKey, turn);
    void readSidebarRow(gateway, sessionKey, { participated, orAnyones: () => true }).then(
      (row) => {
        if (readsRef.current.latest !== latest || latest.get(sessionKey) !== turn) return;
        setRead((held) => {
          const rows = new Map(held.participated === participated ? held.rows : []);
          if (row) rows.set(sessionKey, rowToSidebarSession(row, { sortByOperator: participated }));
          else rows.delete(sessionKey);
          return { participated, rows };
        });
      },
      // Not read: the next results ask again.
      () => { if (latest.get(sessionKey) === turn) latest.delete(sessionKey); },
    );
  }, [gateway, participated]);

  const asked = JSON.stringify(keys);
  useEffect(() => {
    // Messages may be missed while the connection is gone.
    if (status !== "connected") readsRef.current = { participated, latest: new Map() };
    if (!still || !shown || status !== "connected") return;
    const wanted = JSON.parse(asked) as string[];
    // No events are heard for a chat that is not shown, so it is asked again when it comes back.
    for (const sessionKey of [...readsRef.current.latest.keys()]) {
      if (!wanted.includes(sessionKey)) readsRef.current.latest.delete(sessionKey);
    }
    for (const sessionKey of wanted) {
      const { participated: view, latest } = readsRef.current;
      if (view !== participated || !latest.has(sessionKey)) readRow(sessionKey);
    }
  }, [asked, participated, readRow, shown, status, still]);

  const latestReadRow = useRef(readRow);
  latestReadRow.current = readRow;
  const latestAsked = useRef(asked);
  latestAsked.current = asked;
  const changedRef = useRef<Set<string>>(new Set());
  const reread = useMemo(() => createThrottledTask(() => {
    const wanted = JSON.parse(latestAsked.current) as string[];
    const changed = [...changedRef.current].filter((sessionKey) => wanted.includes(sessionKey));
    changedRef.current.clear();
    for (const sessionKey of changed) latestReadRow.current(sessionKey);
  }, { windowMs: REREAD_MS, leading: false }), []);
  useEffect(() => () => reread.cancel(), [reread]);
  useOrchestrationEvents(useCallback((event) => {
    if (event.type !== "session_index.updated" || !event.entityId) return;
    if (!(JSON.parse(asked) as string[]).includes(event.entityId)) return;
    changedRef.current.add(event.entityId);
    reread.request();
  }, [asked, reread]));

  return read.rows;
}
