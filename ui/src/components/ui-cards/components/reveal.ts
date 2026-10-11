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
 *
 * `hold` keeps the body's top where it is on screen while it closes
 * (lib/keep-in-place.ts, every frame and the instant close alike): a choice
 * row's detail folding after the answer (DECISIONS 69) shrinks the card, and
 * when the card is last in a thread at its bottom the range shrinks under it,
 * which would drag everything above it down. Each written height is followed
 * in the same frame by the correction, so nothing above the body moves.
 *
 * `empty` says the body has nothing to reveal (DECISIONS 79): a fare that came
 * with no rules drew a "Fare rules" toggle opening onto nothing, and a picked
 * place with no hours or links grew an empty gap. The caller draws nothing
 * then (the `hidden` attribute, so the body stays mounted and is watched): the
 * check runs before the first paint and again whenever the body changes, so a
 * body that gains something later (the agent's ui_update) comes back.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { animate } from "framer-motion";
import { keepInPlace } from "@/lib/keep-in-place";
import { useReduce } from "./motion";

export function useHeightReveal(open: boolean, visualDuration: number, hold = false) {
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
      if (open || !holding.current) {
        el.style.height = height;
        return;
      }
      const before = el.getBoundingClientRect().top;
      el.style.height = height;
      keepInPlace(el, before);
    };
    if (open) setCollapsed(false);
    if (reduce) {
      write(open ? "auto" : "0px");
      if (!open) setCollapsed(true);
      return;
    }
    const controls = animate(from, to, {
      type: "spring",
      visualDuration,
      bounce: 0,
      onUpdate: (value) => {
        write(`${Math.round(value)}px`);
      },
      onComplete: () => {
        if (open) el.style.height = "auto";
        else setCollapsed(true);
      },
    });
    return () => controls.stop();
  }, [open, reduce, visualDuration]);

  const empty = useNothingDrawn(inner);
  return { box, inner, collapsed, empty };
}

/** What draws on its own with no words: a picture, an icon, a sound, a frame or a control. */
const DRAWN = "img, svg, video, audio, canvas, iframe, input, select, textarea, button, [role='img']";

/**
 * Whether an element shows a person nothing: no words and nothing that draws on its own, outside what is itself
 * `hidden` (a disclosure inside it with nothing to open). A Fact list with no facts is an empty list; a Link with no
 * address, a Text with no words and a Row of those draw no element that counts.
 */
export function drawsNothing(root: Element): boolean {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => (node instanceof Element && node.hasAttribute("hidden") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node instanceof Element ? node.matches(DRAWN) : Boolean(node.textContent?.trim())) return false;
  }
  return true;
}

/**
 * Whether the element in `ref` draws nothing (`drawsNothing`), checked before the first paint and whenever anything
 * under it changes. False until the element mounts, so a body with something in it draws exactly as before.
 */
export function useNothingDrawn(ref: RefObject<HTMLElement | null>): boolean {
  const [empty, setEmpty] = useState(false);
  const watched = useRef<{ el: HTMLElement; observer?: MutationObserver } | null>(null);
  // Every commit: cheap when the element is the one already watched; a body that mounts later is watched from then.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === (watched.current?.el ?? null)) return;
    watched.current?.observer?.disconnect();
    watched.current = null;
    if (!el) return;
    const check = () => setEmpty(drawsNothing(el));
    check();
    const observer = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(check);
    observer?.observe(el, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["hidden"] });
    watched.current = { el, observer };
  });
  useEffect(() => () => watched.current?.observer?.disconnect(), []);
  return empty;
}
