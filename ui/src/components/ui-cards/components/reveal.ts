/**
 * A body whose height opens and closes through a measured wrapper (dev-skill
 * ui-motion, "Disclosure and row expand"; private-repo/1p/plans/ui-cards/sections/06-look-and-motion.md):
 * the content's height is measured and moved by a bounce-0 spring written to
 * the DOM as whole pixels, so whatever sits below never lands on a half pixel;
 * `auto` once open, and `collapsed` once closed so the body can take
 * `visibility: hidden` (out of the tab order and the accessibility tree). It
 * draws at rest on mount and moves instantly under reduced motion, and nothing
 * runs once it has settled. A Disclosure's body and a choice row's detail
 * (DECISIONS 67) share it, each with its own duration.
 *
 * `hold` keeps the body's top where it is on screen while it closes
 * (lib/keep-in-place.ts, every frame and the instant close alike): a choice
 * row's detail folding after the answer (DECISIONS 69) shrinks the card, and
 * when the card is last in a thread at its bottom the range shrinks under it,
 * which would drag everything above it down. Each written height is followed
 * in the same frame by the correction, so nothing above the body moves.
 * `"both ways"` keeps it while the body opens too: a thread at its end follows
 * what grows, and would lift everything above a notice that is opened there.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { keepInPlace } from "@/lib/keep-in-place";
import { writeOwnHeight } from "@/lib/self-moving-height";
import { tween, useReduce } from "./motion";

export type HeightRevealHold = boolean | "both ways" | "in-range";

export function useHeightReveal(open: boolean, visualDuration: number, hold: HeightRevealHold = false) {
  const reduce = useReduce();
  const [collapsed, setCollapsed] = useState(!open);
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);
  // Read when a height is written, so a hold that comes with the close needs no restart of the move.
  const holding = useRef(hold);
  holding.current = hold;

  useLayoutEffect(() => {
    const el = box.current;
    const content = inner.current;
    if (!el || !content) return;
    if (!mounted.current) {
      mounted.current = true;
      el.style.height = open ? "auto" : "0px";
      setCollapsed(!open);
      return;
    }
    const to = open ? content.offsetHeight : 0;
    const from = el.style.height === "auto" ? el.offsetHeight : parseFloat(el.style.height) || 0;
    const write = (height: string) => {
      if (!holding.current || (open && holding.current !== "both ways")) {
        writeOwnHeight(el, height);
        return;
      }
      const before = el.getBoundingClientRect().top;
      writeOwnHeight(el, height, true);
      keepInPlace(el, before, holding.current === "in-range" ? { extendBottom: false } : undefined);
    };
    if (open) setCollapsed(false);
    if (reduce) {
      write(open ? "auto" : "0px");
      if (!open) setCollapsed(true);
      return;
    }
    let at = from;
    const controls = tween(from, to, {
      type: "spring",
      visualDuration,
      bounce: 0,
      onUpdate: (value) => {
        // A frame that changes nothing writes nothing: a hold would make the thread skip that frame's follow.
        const next = Math.round(value);
        if (next === at) return;
        at = next;
        write(`${next}px`);
      },
      onComplete: () => {
        // Written like a frame: `auto` can differ by a fraction, and an unheld one would be followed.
        if (open) write("auto");
        else setCollapsed(true);
      },
    });
    return () => controls.stop();
  }, [open, reduce, visualDuration]);

  return { box, inner, collapsed };
}
