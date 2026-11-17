import { useEffect, useState } from "react";

/** Where an item is in its life on screen: drawn as it was, just added, or on its way out. */
export type Phase = "settled" | "entering" | "leaving";

export type Grown<T> = { item: T; key: string; phase: Phase };

/** How long a new item's grow-in runs, and how long a removed one stays to leave (shorter and quieter, ui-motion). */
export const ENTER_MS = 200;
export const EXIT_MS = 150;

type Life<T> = {
  /** The items as the last render drew them, by key. */
  known: Map<string, T>;
  /** Keys added since the view was drawn, until their grow-in has run. */
  entering: Set<string>;
  /** Items removed since, with what they last were, until their exit has run. */
  leaving: Map<string, T>;
};

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Whether the keys are the ones drawn last, as sets: a key given twice is drawn once, and must not read as a change every render. */
function sameKeys<T>(known: Map<string, T>, keys: readonly string[]): boolean {
  const distinct = new Set(keys);
  return known.size === distinct.size && keys.every((key) => known.has(key));
}

/**
 * The items of a list that grows and shrinks while it is on screen, with the phase each is in: only an item added
 * after the first draw enters, and one removed stays for its exit, so a reload or a first draw shows the list
 * settled and the rest of it never moves (ui-motion, "Entering groups"; ui-design, "Animate only the newly added
 * element"). Under reduced motion nothing enters or lingers. The change is read at render time (ui/AGENTS.md), so
 * no frame shows the old list under the new one; the clock only ends the phases.
 */
export function useGrowth<T>(items: readonly T[], keyOf: (item: T) => string): Grown<T>[] {
  const keys = items.map(keyOf);
  const [life, setLife] = useState<Life<T>>(() => ({
    known: new Map(items.map((item) => [keyOf(item), item])),
    entering: new Set(),
    leaving: new Map(),
  }));

  let current = life;
  if (!sameKeys(life.known, keys)) {
    const still = reducedMotion();
    const known = new Map(items.map((item) => [keyOf(item), item]));
    const entering = new Set(life.entering);
    const leaving = new Map(life.leaving);
    for (const key of keys) {
      if (!life.known.has(key) && !still) entering.add(key);
      leaving.delete(key);
    }
    for (const [key, item] of life.known) {
      if (!known.has(key) && !still) leaving.set(key, item);
    }
    for (const key of [...entering]) if (!known.has(key)) entering.delete(key);
    current = { known, entering, leaving };
    setLife(current);
  }

  const { entering, leaving } = current;
  useEffect(() => {
    if (entering.size === 0) return;
    const timer = setTimeout(() => setLife((now) => ({ ...now, entering: new Set() })), ENTER_MS);
    return () => clearTimeout(timer);
  }, [entering]);
  useEffect(() => {
    if (leaving.size === 0) return;
    const timer = setTimeout(() => setLife((now) => ({ ...now, leaving: new Map() })), EXIT_MS);
    return () => clearTimeout(timer);
  }, [leaving]);

  return [
    ...items.map((item, index): Grown<T> => ({ item, key: keys[index], phase: entering.has(keys[index]) ? "entering" : "settled" })),
    ...[...leaving].map(([key, item]): Grown<T> => ({ item, key, phase: "leaving" })),
  ];
}

/**
 * The classes a phase wears: the house's short fade and zoom for a new item (ui-design), a quieter, quicker one for a
 * leaving item, which can no longer be pressed. Compositor-only, and none under reduced motion.
 */
export function growthClass(phase: Phase): string {
  if (phase === "entering") return "animate-in fade-in-0 zoom-in-90 duration-200 ease-out motion-reduce:animate-none";
  if (phase === "leaving") {
    return "pointer-events-none animate-out fade-out-0 zoom-out-90 duration-150 ease-in fill-mode-forwards motion-reduce:animate-none";
  }
  return "";
}
