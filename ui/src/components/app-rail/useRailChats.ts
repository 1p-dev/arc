import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { GatewayClient } from "@/gateway/client";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import { useChatsNeedingYou } from "@/hooks/useChatsNeedingYou";
import type { RailChat } from "./app-rail-entries";
import { readRailChat, type RailChatRow } from "./rail-chat-read";

interface RailChatReads {
  /** The last rows read, kept past the rail itself: the phone's drawer draws a new one each time it opens. */
  rows: Map<string, RailChatRow>;
  /** The chats a read has ended for, whether or not it found a row. */
  answered: Set<string>;
  /** The chats being read, and whether one is to be read once more. */
  reading: Map<string, boolean>;
  listeners: Set<() => void>;
}
const readsByGateway = new WeakMap<GatewayClient, RailChatReads>();

function readsOf(gateway: GatewayClient): RailChatReads {
  const reads = readsByGateway.get(gateway) ?? { rows: new Map(), answered: new Set(), reading: new Map(), listeners: new Set() };
  readsByGateway.set(gateway, reads);
  return reads;
}

/**
 * One read of a chat at a time, whichever rail asks, and one more when it was asked for meanwhile: the answer on its way
 * may be from before the change.
 */
async function readChat(gateway: GatewayClient, key: string): Promise<void> {
  const { rows, answered, reading, listeners } = readsOf(gateway);
  if (reading.has(key)) {
    reading.set(key, true);
    return;
  }
  reading.set(key, false);
  try {
    const row = await readRailChat(gateway, key);
    if (row) rows.set(key, row);
    else rows.delete(key);
  } catch {
    /* what stands is kept; the next change or reconnect reads again */
  }
  answered.add(key);
  for (const redraw of listeners) redraw();
  const again = reading.get(key);
  reading.delete(key);
  if (again) void readChat(gateway, key);
}

/** Re-read one chat into the shared rail cache. */
export function refreshRailChat(gateway: GatewayClient, key: string): Promise<void> {
  return readChat(gateway, key);
}

const tabIsShown = () => document.visibilityState !== "hidden";
function onTabShownOrHidden(changed: () => void): () => void {
  document.addEventListener("visibilitychange", changed);
  return () => document.removeEventListener("visibilitychange", changed);
}

/**
 * The chats the saved order names, each read alone, and again as soon as something about it changes. One that is not
 * loaded yet, or is gone or in the Trash, is left out. Whether one waits for the person is the chat list's own value.
 */
export function useRailChats(sessionKeys: readonly string[]): (RailChat & Pick<RailChatRow, "agentId" | "avatarKind" | "avatarValue">)[] {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  // The keys as one text, so that the same keys in a new list read nothing again.
  const asked = JSON.stringify(sessionKeys);
  const keys = useMemo(() => JSON.parse(asked) as string[], [asked]);
  const [, setReads] = useState(0);
  const waiting = useChatsNeedingYou();
  const shown = useSyncExternalStore(onTabShownOrHidden, tabIsShown);
  const readKeysRef = useRef<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const { listeners } = readsOf(gateway);
    const redraw = () => setReads((count) => count + 1);
    listeners.add(redraw);
    return () => void listeners.delete(redraw);
  }, [gateway]);

  useEffect(() => {
    // Changes may be missed while the connection is gone, so then every chat is read again. That waits for the tab to be
    // shown: the events start anew only then, and what changed between a read in the hidden tab and them is never told.
    if (status !== "connected") readKeysRef.current = new Set();
    if (status !== "connected" || !shown) return;
    const alreadyRead = readKeysRef.current;
    readKeysRef.current = new Set(keys);
    for (const key of keys) if (!alreadyRead.has(key)) void readChat(gateway, key);
  }, [gateway, keys, shown, status]);

  useOrchestrationEvents(
    useCallback(
      (event) => {
        if (event.type !== "session_index.updated" && event.type !== "session_index.read" && event.type !== "session_index.read_scope") return;
        // A change to many chats at once names none of them.
        const many = event.type === "session_index.read_scope" || event.entityId === "*";
        const changed = event.entityId.toLowerCase();
        for (const key of keys) if (many || key.toLowerCase() === changed) void readChat(gateway, key);
      },
      [gateway, keys],
    ),
  );

  return keys.flatMap((sessionKey) => {
    const row = readsOf(gateway).rows.get(sessionKey);
    return row ? [{ sessionKey, ...row, needsYou: waiting.has(sessionKey.toLowerCase()) }] : [];
  });
}

/** Whether every one of these chats has been read once. `useRailChats` redraws its caller as the answers come. */
export function useRailChatsRead(sessionKeys: readonly string[]): boolean {
  const { answered } = readsOf(useGateway());
  return sessionKeys.every((key) => answered.has(key));
}
