/**
 * How the queue above the text box opens, grows and closes: by its own height, so the text box under it stays where it
 * is and the chat above moves with it (lib/self-moving-height.ts).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { tween } from "@/components/ui-cards/components/motion";
import { placesAtOnce } from "@/lib/motion-pace";
import { clearOwnRemainder, writeOwnHeight } from "@/lib/self-moving-height";
import { moveLeft } from "./glide-spring";

/** The whole of the glide's curve; 95% of the way is about 240 ms (glide-spring.ts). */
const MOVE_S = 0.4;
const CLOSED_MS = 440;

/**
 * `inner`'s height, eased on `box` whenever `content` changes it. `closed` says that nothing is left to show. A panel
 * that mounts with something in it is drawn at rest.
 */
export function useEasedHeight(content: unknown, empty: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const height = useRef<number | null>(null);
  const [closed, setClosed] = useState(empty);
  if (!empty && closed) setClosed(false);

  /** The move under way and where it is going. */
  const moving = useRef<{ to: number; empty: boolean; stop: () => void } | null>(null);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !inner.current) return;
    const from = height.current;
    // Back to the height it was drawn at before anything reads the layout: read with a shorter queue in place, the
    // browser would clamp the chat's scroll to a range it never has. Not a move, so it is not noted as one.
    if (from !== null) el.style.height = `${from}px`;
    const to = empty ? 0 : inner.current.offsetHeight;
    // The server sends the same rows again, in the answer to a send and in its push: a move already on its way there
    // goes on, or it would start again from rest.
    if (moving.current?.to === to && moving.current.empty === empty) return;
    moving.current?.stop();
    moving.current = null;
    const rest = () => {
      moving.current = null;
      clearOwnRemainder(el);
      height.current = to;
      el.style.height = empty ? "0px" : "auto";
      if (empty) setClosed(true);
    };
    if (from === null || from === to || document.hidden || placesAtOnce()) {
      rest();
      return;
    }
    const startTween = () => {
      const move = tween(from, to, {
        duration: MOVE_S,
        ease: (part) => (part >= 1 ? 1 : 1 - moveLeft(part * MOVE_S)),
        onUpdate: (value) => {
          height.current = Math.round(value);
          writeOwnHeight(el, `${height.current}px`, false, value);
        },
        onComplete: rest,
      });
      return () => {
        clearOwnRemainder(el);
        move.stop();
      };
    };
    // A joining message's row leaves the queue in the same commit its bubble mounts (AgentRuntimeProvider.tsx), and
    // row-glide starts moving the thread from this frame's ResizeObserver callback (first step on the next animation
    // frame). Starting a shrink from a ResizeObserver in the same frame gives both curves the same start time and first
    // frame, regardless of when the commit ran.
    if (to < from && typeof ResizeObserver !== "undefined") {
      let active = true;
      let stopTween: (() => void) | null = null;
      const ro = new ResizeObserver(() => {
        ro.disconnect();
        if (!active) return;
        if (document.hidden || placesAtOnce()) {
          rest();
          return;
        }
        stopTween = startTween();
      });
      ro.observe(el);
      moving.current = {
        to,
        empty,
        stop: () => {
          active = false;
          ro.disconnect();
          stopTween?.();
        },
      };
      return;
    }
    const stopTween = startTween();
    moving.current = { to, empty, stop: stopTween };
  }, [content, empty]);

  useLayoutEffect(
    () => () => {
      moving.current?.stop();
      moving.current = null;
    },
    [],
  );

  return { box, inner, closed };
}

/**
 * The queue's count for the composer's frame. The queue and the text box share one frame, which stays until the queue
 * has closed: `closing` is that time, in which the frame's corners go back to the text box's own.
 */
export function useQueueFrame(count: number): { framedCount: number; closing: boolean } {
  const [last, setLast] = useState(count);
  const instant = count === 0 && last > 0 && placesAtOnce();
  if (count > 0 && last !== count) setLast(count);
  else if (instant) setLast(0);
  useEffect(() => {
    if (count > 0 || last === 0) return;
    if (placesAtOnce()) {
      setLast(0);
      return;
    }
    const timer = window.setTimeout(() => setLast(0), CLOSED_MS);
    return () => window.clearTimeout(timer);
  }, [count, last]);
  const closing = count === 0 && last > 0 && !instant;
  return { framedCount: closing ? last : count, closing };
}
