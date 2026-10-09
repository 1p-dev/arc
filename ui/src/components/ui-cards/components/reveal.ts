/**
 * A body whose height opens and closes through a measured wrapper (dev-skill
 * ui-motion, "Disclosure and row expand"; planning/ui-cards/MOTION-AND-SURFACES.md):
 * the content's height is measured and moved by a bounce-0 spring written to
 * the DOM as whole pixels, so whatever sits below never lands on a half pixel;
 * `auto` once open, and `collapsed` once closed so the body can take
 * `visibility: hidden` (out of the tab order and the accessibility tree). It
 * draws at rest on mount and moves instantly under reduced motion, and nothing
 * runs once it has settled. A Disclosure's body and a choice row's detail
 * (DECISIONS 67) share it, each with its own duration.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { animate } from "framer-motion";
import { useReduce } from "./motion";

export function useHeightReveal(open: boolean, visualDuration: number) {
  const reduce = useReduce();
  const [collapsed, setCollapsed] = useState(!open);
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const mounted = useRef(false);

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
    if (open) setCollapsed(false);
    if (reduce) {
      el.style.height = open ? "auto" : "0px";
      if (!open) setCollapsed(true);
      return;
    }
    const controls = animate(from, to, {
      type: "spring",
      visualDuration,
      bounce: 0,
      onUpdate: (value) => {
        el.style.height = `${Math.round(value)}px`;
      },
      onComplete: () => {
        if (open) el.style.height = "auto";
        else setCollapsed(true);
      },
    });
    return () => controls.stop();
  }, [open, reduce, visualDuration]);

  return { box, inner, collapsed };
}
