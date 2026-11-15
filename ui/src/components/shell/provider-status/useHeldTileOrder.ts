/**
 * Holds the tiles' parts (./tile-order.ts) still while the provider panel is open, so a tile does not jump to another
 * place under the operator's eye, mid-scroll, when its account pauses or starts work. The parts are taken when the
 * panel opens and again when a refresh the operator asked for has landed; between those a state change shows on its
 * tile but moves nothing. While the panel is closed the live parts apply. A tile that appears while the panel is open
 * takes its live part.
 */
import { useCallback, useMemo, useState } from "react";
import type { TileOrderPart } from "./tile-order";

type Parts = Record<string, TileOrderPart>;

export function useHeldTileOrder(
  live: Parts,
  usageRefreshing: boolean,
): {
  parts: Parts;
  /** Take the current parts: the panel has opened. */
  hold: () => void;
  /** Take them again once the usage read now under way has landed: the operator pressed refresh. */
  holdAfterRefresh: () => void;
  /** Let the live parts apply: the panel has closed. */
  release: () => void;
} {
  const [held, setHeld] = useState<Parts | null>(null);
  const [refresh, setRefresh] = useState<"asked" | "reading" | null>(null);

  // At render time, so the new order arrives in the same commit as the figures that decided it.
  if (refresh === "asked" && usageRefreshing) setRefresh("reading");
  if (refresh === "reading" && !usageRefreshing) {
    setRefresh(null);
    setHeld(live);
  }

  const hold = useCallback(() => setHeld(live), [live]);
  const holdAfterRefresh = useCallback(() => setRefresh("asked"), []);
  const release = useCallback(() => {
    setHeld(null);
    setRefresh(null);
  }, []);
  const parts = useMemo(() => (held ? { ...live, ...held } : live), [held, live]);
  return { parts, hold, holdAfterRefresh, release };
}
