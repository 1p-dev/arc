/**
 * What has just left a scroller, or shrunk to a line, fades out over its old place while the rows around it close up.
 *
 * The layout drops it at once, so nothing waits for it: a copy of what was drawn is laid over the scroller, out of the
 * flow, uncovered as the rows move in and gone after 160 ms. A scroller that eases its rows offers the layer the copy
 * goes in and says whether it is easing now (the chat thread, components/assistant-ui/thread/Thread.tsx). Anywhere
 * else, away from the end, in a hidden tab and under reduced motion there is no copy, and the change is instant.
 */
import { scrollerOf } from "./keep-in-place";
import { placesAtOnce } from "./motion-pace";

export type GhostLayer = {
  /** Lies over the scroller, clips to it and takes no presses. */
  readonly element: HTMLElement;
  /** Whether the scroller eases its rows now. */
  easing(): boolean;
  /** How much of a move is still to go, 1 to 0, `seconds` after it began. */
  left(seconds: number): number;
};

const layers = new WeakMap<Element, GhostLayer>();

export function registerGhostLayer(scroller: Element, layer: GhostLayer): () => void {
  layers.set(scroller, layer);
  return () => {
    if (layers.get(scroller) === layer) layers.delete(scroller);
  };
}

/** Where a secret is typed: a password, or the text area of a card's vault field that takes a block. */
const SECRET_FIELDS = 'input[type="password"], [data-view="VaultField"] textarea';

export const LEAVE_MS = 160;
const FRAMES = 8;

export type Leaving = {
  /** Lays the copy over the old place. `height` is what stands there now, 0 when nothing does. */
  fade(height: number): void;
};

type Scrolled = { index: number; top: number; left: number };

/** `el` and all in it, in an order its copy shares. */
const withinOf = (el: Element): Element[] => [el, ...el.querySelectorAll("*")];

/** The boxes in `el` that were scrolled, and how far. */
function scrolledIn(el: Element): Scrolled[] {
  return withinOf(el).flatMap(({ scrollTop: top, scrollLeft: left }, index) => (top || left ? [{ index, top, left }] : []));
}

/** Copies `el` as it is drawn now. Call it before the change; null when there is nothing to fade. */
export function captureLeaving(el: HTMLElement): Leaving | null {
  if (document.hidden || placesAtOnce() || typeof el.animate !== "function") return null;
  // A copy of one of these would load it again.
  if (el.querySelector("iframe, video, audio")) return null;
  const scroller = scrollerOf(el);
  const layer = scroller ? layers.get(scroller) : undefined;
  if (!scroller || !layer?.easing()) return null;
  const rect = el.getBoundingClientRect();
  const view = scroller.getBoundingClientRect();
  if (rect.height === 0 || rect.bottom <= view.top || rect.top >= view.bottom) return null;
  // At its end the rows above come down over the place; otherwise the rows below come up.
  const fromTop = scroller.scrollHeight > scroller.clientHeight + 1 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 2;
  const copy = el.cloneNode(true) as HTMLElement;
  // A copied field holds what was typed in it, and a secret is to be in the page once.
  for (const secret of copy.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(SECRET_FIELDS)) secret.value = "";
  const scrolled = scrolledIn(el);

  return {
    fade(height) {
      if (!layer.element.isConnected) return;
      const over = layer.element.getBoundingClientRect();
      copy.inert = true;
      copy.setAttribute("aria-hidden", "true");
      copy.removeAttribute("id");
      for (const named of copy.querySelectorAll("[id]")) named.removeAttribute("id");
      Object.assign(copy.style, {
        position: "absolute",
        // Its place on screen already holds the move it was in.
        transform: "none",
        opacity: "",
        margin: "0",
        top: `${rect.top - over.top}px`,
        left: `${rect.left - over.left}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
      layer.element.append(copy);
      // A copy starts at the top of its boxes, and holds another place only once it is laid out.
      const copied = scrolled.length > 0 ? withinOf(copy) : [];
      for (const { index, top, left } of scrolled) {
        copied[index].scrollTop = top;
        copied[index].scrollLeft = left;
      }
      const closes = Math.max(0, rect.height - height);
      const frames = Array.from({ length: FRAMES + 1 }, (_, i) => {
        const gone = closes * (1 - layer.left((i / FRAMES) * (LEAVE_MS / 1000)));
        return { opacity: 1 - i / FRAMES, clipPath: fromTop ? `inset(${gone}px 0 0 0)` : `inset(0 0 ${gone}px 0)` };
      });
      const fade = copy.animate(frames, { duration: LEAVE_MS, fill: "forwards" });
      const remove = () => {
        document.removeEventListener("visibilitychange", remove);
        copy.remove();
        fade.cancel();
      };
      // A hidden page never ends an animation, and would keep the copy.
      document.addEventListener("visibilitychange", remove);
      fade.onfinish = remove;
    },
  };
}
