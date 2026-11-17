import { useEffect, useState } from "react";

/** Where an item is in its life on screen: drawn as it was, just added, or on its way out. */
export type Phase = "settled" | "entering" | "leaving";

export type Grown<T> = { item: T; key: string; phase: Phase };

/** How long a new item's grow-in runs, and how long a removed one stays to leave (shorter and quieter, ui-motion). */
export const ENTER_MS = 200;
export const EXIT_MS = 150;

/** Each phase ends at its own time (ms since the epoch), so a later change never extends an earlier one. */
type Life<T> = {
  /** The items as the last render drew them, by key. */
  known: Map<string, T>;
  /** Keys added since the view was drawn, until the time their grow-in has run. */
  entering: Map<string, number>;
  /** Items removed since, with what they last were, until the time their exit has run. */
  leaving: Map<string, { item: T; until: number }>;
};

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

/** Whether the keys are the ones drawn last, as sets: a key given twice is drawn once, and must not read as a change every render. */
function sameKeys<T>(known: Map<string, T>, keys: readonly string[]): boolean {
  const distinct = new Set(keys);
  return known.size === distinct.size && keys.every((key) => known.has(key));
}

/** What is left of `life` at `now`: the phases whose time has not run out. */
function pruned<T>(life: Life<T>, now: number): Life<T> {
  const entering = new Map([...life.entering].filter(([, until]) => until > now));
  const leaving = new Map([...life.leaving].filter(([, gone]) => gone.until > now));
  return entering.size === life.entering.size && leaving.size === life.leaving.size ? life : { ...life, entering, leaving };
}

/**
 * The items of a list that grows and shrinks while it is on screen, with the phase each is in: only an item added
 * after the first draw enters, and one removed stays for its exit, so a reload or a first draw shows the list
 * settled and the rest of it never moves (ui-motion, "Entering groups"; ui-design, "Animate only the newly added
 * element"). Under reduced motion nothing enters or lingers. The change is read at render time (ui/AGENTS.md), so
 * no frame shows the old list under the new one; the clock only ends the phases, each at its own time.
 */
export function useGrowth<T>(items: readonly T[], keyOf: (item: T) => string): Grown<T>[] {
  const keys = items.map(keyOf);
  const [life, setLife] = useState<Life<T>>(() => ({
    known: new Map(items.map((item) => [keyOf(item), item])),
    entering: new Map(),
    leaving: new Map(),
  }));

  let current = life;
  if (!sameKeys(life.known, keys)) {
    const still = reducedMotion();
    const now = Date.now();
    const known = new Map(items.map((item) => [keyOf(item), item]));
    const entering = new Map(life.entering);
    const leaving = new Map(life.leaving);
    for (const key of keys) {
      if (!life.known.has(key) && !still) entering.set(key, now + ENTER_MS);
      leaving.delete(key);
    }
    for (const [key, item] of life.known) {
      if (!known.has(key) && !still) leaving.set(key, { item, until: now + EXIT_MS });
    }
    for (const key of [...entering.keys()]) if (!known.has(key)) entering.delete(key);
    current = { known, entering, leaving };
    setLife(current);
  }

  // One timer, for the earliest end among the phases still running; it prunes what has ended and the effect sets the
  // next. A change in between does not move any phase's end.
  useEffect(() => {
    const ends = [...current.entering.values(), ...[...current.leaving.values()].map((gone) => gone.until)];
    if (ends.length === 0) return;
    const timer = setTimeout(() => setLife((now) => pruned(now, Date.now())), Math.max(0, Math.min(...ends) - Date.now()) + 1);
    return () => clearTimeout(timer);
  }, [current]);

  return [
    ...items.map((item, index): Grown<T> => ({ item, key: keys[index], phase: current.entering.has(keys[index]) ? "entering" : "settled" })),
    ...[...current.leaving].map(([key, gone]): Grown<T> => ({ item: gone.item, key, phase: "leaving" })),
  ];
}

/**
 * The classes a phase wears: the house's short fade and zoom for a new item (ui-design), a quieter, quicker one for a
 * leaving item, which can no longer be pressed. Compositor-only, and none under reduced motion. The leaving one holds
 * its end state (`fill-mode-forwards`) only for the 150 ms before its item leaves the page, so it pins no layer for
 * longer than the animation itself.
 */
export function growthClass(phase: Phase): string {
  if (phase === "entering") return "animate-in fade-in-0 zoom-in-95 duration-200 ease-out motion-reduce:animate-none";
  if (phase === "leaving") {
    return "pointer-events-none animate-out fade-out-0 zoom-out-95 duration-150 ease-in fill-mode-forwards motion-reduce:animate-none";
  }
  return "";
}
