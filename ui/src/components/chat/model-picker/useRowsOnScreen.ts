import { useEffect, useRef, useState, type RefObject } from "react";

const NONE: readonly string[] = [];

function sameRefs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((ref, i) => ref === b[i]);
}

function refsOf(rows: Iterable<Element>): string[] {
  const refs = [...rows].map((row) => (row as HTMLElement).dataset.modelRow ?? "").filter(Boolean);
  return [...new Set(refs)];
}

/**
 * The `provider/model` refs of the model rows a person can see in the picker's
 * list now. A router's group can hold hundreds of models, so what is asked per
 * row is asked only for these. Without IntersectionObserver every listed row
 * counts as seen.
 */
export function useRowsOnScreen(listRef: RefObject<HTMLElement>, enabled: boolean): readonly string[] {
  const [refs, setRefs] = useState<readonly string[]>(NONE);
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    if (!enabled || !listRef.current || typeof IntersectionObserver === "undefined") return;
    // Elements, not refs: a search can swap a row for another one of the same model.
    const seen = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) seen.add(entry.target);
          else seen.delete(entry.target);
        }
        const next = refsOf(seen);
        setRefs((cur) => (sameRefs(cur, next) ? cur : next));
      },
      { root: listRef.current },
    );
    observerRef.current = observer;
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [enabled, listRef]);

  // After every render, since a search, a fold or another provider changes the rows. Observing a row twice does nothing.
  useEffect(() => {
    if (!enabled) return;
    const rows = listRef.current?.querySelectorAll("[data-model-row]") ?? [];
    const observer = observerRef.current;
    if (observer) {
      rows.forEach((row) => observer.observe(row));
      return;
    }
    const next = refsOf(rows);
    setRefs((cur) => (sameRefs(cur, next) ? cur : next));
  });

  return enabled ? refs : NONE;
}
