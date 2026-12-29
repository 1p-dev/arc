import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { APPS_CHANGED_EVENT } from "@/components/apps/apps-registry-api";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { fetchSavedRail, saveRailChange } from "./app-rail-api";
import { orderAppRail, withMove, type AppRailChange, type SavedRailEntry } from "./app-rail-order";
import type { AppRailGroups } from "./app-rail-types";

// The last order read, so a rail that is mounted again stands in it from its first frame.
let lastSaved: SavedRailEntry[] = [];
let lastSavedRead = false;

export function resetAppRailOrderForTests(): void {
  lastSaved = [];
  lastSavedRead = false;
}

/**
 * The saved order: read on connecting and whenever it may have changed in another window or by an agent.
 *
 * A move is drawn at once and saved behind it. When it is refused the entry goes back where it was, with the reason as
 * a notice. Adding and removing are drawn when they are saved, since a project's pin and a page's place on the menu
 * arrive with their own stores. An order that cannot be read leaves the last one, or the built-in one, standing.
 */
export function useAppRailOrder() {
  const gateway = useGateway();
  const { status } = useGatewayStatus();
  const [saved, setSaved] = useState(lastSaved);
  /** The order has been asked for and answered, if only with a refusal. */
  const [savedRead, setSavedRead] = useState(lastSavedRead);
  const [moving, setMoving] = useState<readonly AppRailChange[]>([]);
  /** Counts the changes answered, so a read that was under way during one is known to be old. */
  const answered = useRef(0);

  const take = useCallback((next: SavedRailEntry[]) => {
    lastSaved = next;
    setSaved(next);
  }, []);

  useEffect(() => {
    if (status !== "connected") return;
    let current = true;
    const done = () => {
      lastSavedRead = true;
      setSavedRead(true);
    };
    const read = () => {
      const before = answered.current;
      fetchSavedRail(gateway).then(
        (next) => {
          if (!current) return;
          if (answered.current !== before) return read();
          take(next);
          done();
        },
        () => {
          // The order that stands is kept; the next change or reconnect reads again.
          if (current) done();
        },
      );
    };
    read();
    const off = gateway.on(APPS_CHANGED_EVENT, read);
    return () => {
      current = false;
      off();
    };
  }, [gateway, status, take]);

  /** Saves one change. Answers whether it was made; a refusal has been shown by then. */
  const change = useCallback(
    async (next: AppRailChange): Promise<boolean> => {
      if (next.op === "move") setMoving((all) => [...all, next]);
      try {
        const order = await saveRailChange(gateway, next);
        answered.current += 1;
        take(order);
        return true;
      } catch (error) {
        toast.error(error instanceof Error && error.message ? error.message : "Could not save the order.");
        return false;
      } finally {
        setMoving((all) => all.filter((move) => move !== next));
      }
    },
    [gateway, take],
  );

  const order = useCallback(
    (groups: AppRailGroups): AppRailGroups => moving.reduce(withMove, orderAppRail(groups, saved)),
    [moving, saved],
  );

  return { saved, savedRead, order, change };
}
