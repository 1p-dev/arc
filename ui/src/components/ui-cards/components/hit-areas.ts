/**
 * Presses that never overlap (live check 2026-10-12, recheck R13). On a coarse pointer every control under 44 px takes an
 * invisible press layer reaching 44 by 44 px (components.css, the touch block). Centred on each control alone, a layer
 * reached over a neighbour closer than that: a tap low on a "Product page" link pressed the Shortlist button 2 px under
 * it, and answered the card; a link under a picture took the bottom of the picture's own press. So each layer is fitted
 * to the controls round it: where a neighbour sits closer than the layer would reach, the layer stops at the middle of
 * the gap when the neighbour has a layer of its own (or short of the neighbour's own reach, if that leaves it more), and
 * at the neighbour's edge when it has none. What a cut takes on one side is grown on the other where nothing is (live
 * phone check F8: Start over cut to 33 px tall above the go-again, with empty space over it). No point is then two
 * controls' presses, and a press on a control's face is always that control's. Chrome hit-tests a box on whole pixels, so two layers sharing a gap stop half a pixel short of
 * its middle, and a layer stops a pixel short of a face. The reach is written as `--uc-hit` (the layer's insets) on each
 * control, measured on the card's own boxes whenever the card's size, a control's size, its tree, a picture's load or
 * a scroll inside it changes.
 */
import { useEffect, type RefObject } from "react";

/**
 * The controls components.css gives a layer (each a button or a link), and every control a layer keeps clear of. A box
 * here is `[top, right, bottom, left]`, the order of the layer's insets.
 */
const LAYERED = ".uc-btn,.uc-link,.uc-chip,.uc-disc-btn,.uc-kv-remove,button.uc-file-open,.uc-file-remove,.uc-field-link,.uc-audio-play,.uc-answered-change,.uc-track-item,.uc-checkbox,.uc-radio";
const CONTROLS = "button,a[href],input,textarea,select,[role=button],[role=radio],[role=checkbox],[role=tab],[role=slider]";

/**
 * Each layered control's reach past its face, fitted to its neighbours: for every other control, apart along the axis
 * with the wider gap, the reaches that would come within a pixel of each other across that gap are cut back. Returns
 * every control found, drawn or not yet (one hidden until a card turns), so a change in its size fits them again.
 */
export function fitHitAreas(root: ParentNode): HTMLElement[] {
  const controls = [...root.querySelectorAll<HTMLElement>(CONTROLS)];
  const all = controls.flatMap((el) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return [];
    const on = el.matches(LAYERED);
    const x = on ? Math.max(0, 22 - r.width / 2) : 0;
    const y = on ? Math.max(0, 22 - r.height / 2) : 0;
    return [{ el, on, box: [r.top, r.right, r.bottom, r.left], want: [y, x, y, x], reach: [y, x, y, x] }];
  });
  for (const a of all) {
    for (const b of all) {
      if (!a.on || a === b || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const gx = Math.max(b.box[3] - a.box[1], a.box[3] - b.box[1]);
      const gy = Math.max(b.box[0] - a.box[2], a.box[0] - b.box[2]);
      if (gx < 0 && gy < 0) continue;
      // Apart along the wider gap (its near and far sides); across it (the same), whether the two would reach within a
      // pixel of each other, as far as each would reach.
      const [near, far, m, g] = gy >= gx ? [0, 2, 3, 1] : [3, 1, 0, 2];
      if (a.box[m] - a.want[m] >= b.box[g] + b.want[g] + 1 || b.box[m] - b.want[m] >= a.box[g] + a.want[g] + 1) continue;
      const [side, other] = a.box[near] < b.box[near] ? [far, near] : [near, far];
      const gap = Math.max(gx, gy);
      a.reach[side] = Math.min(a.reach[side], Math.max(0, gap / 2 - 0.5, gap - b.want[other] - 1));
    }
  }
  // What a cut took on one side is grown on the other, into the free space there, up to a pixel short of whatever lies
  // that way (its press as fitted so far, or its face): the flashcards' Start over at 320, cut to 33 px against the
  // go-again under it, reaches its 44 into the empty foot above (live phone check F8). The side that was not cut first.
  for (const a of all) {
    if (!a.on) continue;
    for (const [one, two] of [[0, 2], [3, 1]]) {
      let lost = a.want[one] + a.want[two] - a.reach[one] - a.reach[two];
      for (const side of a.reach[two] < a.want[two] ? [one, two] : [two, one]) {
        if (lost <= 0) break;
        const grown = Math.min(lost, room(a, side, all));
        a.reach[side] += grown;
        lost -= grown;
      }
    }
  }
  for (const { el, on, reach } of all) if (on) el.style.setProperty("--uc-hit", reach.map((r) => `${-Math.floor(r * 10) / 10}px`).join(" "));
  return controls;
}

type Fitted = { el: HTMLElement; box: number[]; reach: number[] };

/** A control's press as fitted so far: its box grown by its reach (a control with no layer, its face). */
const pressOf = ({ box, reach }: Fitted) => [box[0] - reach[0], box[1] + reach[1], box[2] + reach[2], box[3] - reach[3]];

/**
 * How far `a`'s press may grow on `side` (0 top, 1 right, 2 bottom, 3 left): to a pixel short of the nearest press or
 * face that way among those it meets across, at most; with none there, without bound.
 */
function room(a: Fitted, side: number, all: Fitted[]): number {
  const p = pressOf(a);
  // The other axis's two sides: across a top or bottom the left and right, across a left or right the top and bottom.
  const [lo, hi] = side % 2 ? [0, 2] : [3, 1];
  let free = Infinity;
  for (const b of all) {
    if (b === a || a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const q = pressOf(b);
    if (q[lo] - p[hi] >= 1 || p[lo] - q[hi] >= 1) continue;
    const gap = side === 0 ? p[0] - q[2] : side === 1 ? q[3] - p[1] : side === 2 ? q[0] - p[2] : p[3] - q[1];
    if (gap >= 0) free = Math.min(free, gap - 1);
  }
  return Math.max(0, free);
}

/**
 * Fits the press layers under `ref` (and the chat's mount round it, whose answered tag is a control too) on a coarse
 * pointer, once laid out and again a frame after any change that can move a control (the card's size or a control's,
 * a font or a picture coming in, its tree, a picture's load, a scroll inside it), and once more when a move it set off
 * has settled.
 */
export function useHitAreas(ref: RefObject<HTMLElement | null>, on = true): void {
  useEffect(() => {
    const el = ref.current;
    // No coarse pointer, or no window that can say so (a test's), draws no layer to fit.
    if (!on || !el || !window.matchMedia?.("(pointer: coarse)").matches) return;
    const root = el.closest<HTMLElement>(".uc-mount") ?? el;
    let frame = 0;
    let late: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      for (const control of fitHitAreas(root)) size.observe(control);
    };
    const fit = () => {
      cancelAnimationFrame(frame);
      clearTimeout(late);
      frame = requestAnimationFrame(run);
      // Again once a move it set off has settled (a card turning over, a fan opening): a box read mid-move is not
      // where it comes to rest, and a transform moves nothing a size observer sees.
      late = setTimeout(run, 700);
    };
    const size = new ResizeObserver(fit);
    size.observe(root);
    const tree = new MutationObserver(fit);
    tree.observe(root, { childList: true, subtree: true });
    // A deck's strip on a phone (CardStack.tsx, DECISIONS 95) scrolls sideways under a finger: fitted on every frame of
    // that, the layers would read the layout while it moves. Its cards keep their own layout as it scrolls, and what is
    // not in place is out of reach, so it is fitted once it comes to rest instead.
    const scrolled = (event: Event) => {
      if (!(event.target instanceof Element && event.target.classList.contains("uc-strip"))) fit();
    };
    root.addEventListener("scroll", scrolled, true);
    root.addEventListener("scrollend", fit, true);
    root.addEventListener("load", fit, true);
    fit();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(late);
      size.disconnect();
      tree.disconnect();
      root.removeEventListener("scroll", scrolled, true);
      root.removeEventListener("scrollend", fit, true);
      root.removeEventListener("load", fit, true);
    };
  }, [ref, on]);
}
