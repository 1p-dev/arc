import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import { SWARM_DRAWN_HALF_PX } from "@/components/animations/cube-swarm/cubeSwarmGL";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useWorkingAnimationOn } from "@/lib/working-animation";

/**
 * How long the pointer must rest on the animation before the pop-up opens, so
 * passing over it on the way somewhere else shows nothing (operator,
 * 2026-10-13: "only show after 200ms ... so it doesn't pop up when moving past
 * it with the mouse", then "make the hover delay 400ms, not 200ms").
 */
export const WORKING_ANIMATION_HOVER_OPEN_MS = 400;
/** How long the pop-up waits after the pointer leaves the animation and the pop-up before it closes. */
export const WORKING_ANIMATION_HOVER_CLOSE_MS = 300;
/** Clearance kept beside the composer card: the pop-up is for the animation, not the input. */
const CARD_CLEARANCE_PX = 8;
/** Anything under the pointer that is itself a control keeps its own hover. */
const CONTROL_SELECTOR = "button, a, input, textarea, select, [role='button'], [data-radix-popper-content-wrapper]";

/**
 * A small pop-up over the working animation with a switch that turns it off
 * (operator, 2026-10-13: "a little pop up that appears when you hover over the
 * animation that allows a user to turn it off").
 *
 * The animation's band never takes the pointer (it sits under the transcript
 * and the composer), so the hover is read from the thread instead: the pointer
 * counts as over the animation within SWARM_DRAWN_HALF_PX of the swarm's axis
 * and beside the composer card, where the cubes show, unless it is over a
 * control. The
 * pop-up opens once the pointer has rested there for 400 ms, over the swarm
 * itself, centred where the pointer rests and on the swarm's axis, inside the
 * thread, without taking focus from the input, and
 * closes a moment after the pointer has left both the animation and the
 * pop-up. Once the animation is off there is nothing to hover; Chat settings ›
 * All chats › Display turns it back on. Desktop only: a phone has no hover,
 * and its switch is there too.
 */
export function WorkingAnimationHover({
  bandRef,
  enabled,
  axisY,
}: {
  bandRef: RefObject<HTMLDivElement | null>;
  enabled: boolean;
  /** The swarm's axis, in px down from the band's top edge: the pop-up centres on it. */
  axisY: number;
}) {
  const [on, setOn] = useWorkingAnimationOn();
  const [open, setOpen] = useState(false);
  const [anchorX, setAnchorX] = useState(0);
  // Half the pop-up's height, measured once it shows: it is pulled down by this
  // much so it sits centred on the swarm's axis rather than above it.
  const [halfHeight, setHalfHeight] = useState(26);
  const [boundary, setBoundary] = useState<Element | null>(null);
  const overPopupRef = useRef(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Where the pointer last was over the animation: the pop-up opens there.
  const lastPointRef = useRef({ x: 0, y: 0 });

  // Timer helpers touch only refs and a state setter, so they are made once.
  const cancelClose = useCallback(() => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    closeTimerRef.current = null;
  }, []);
  const cancelOpen = useCallback(() => {
    if (openTimerRef.current) clearTimeout(openTimerRef.current);
    openTimerRef.current = null;
  }, []);
  const scheduleClose = useCallback(() => {
    cancelOpen();
    if (closeTimerRef.current) return;
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (!overPopupRef.current) setOpen(false);
    }, WORKING_ANIMATION_HOVER_CLOSE_MS);
  }, [cancelOpen]);

  useEffect(() => {
    const band = bandRef.current;
    const thread = band?.parentElement;
    if (!enabled || !on || !band || !thread) {
      setOpen(false);
      return;
    }
    const isOverAnimation = (event: PointerEvent): boolean => {
      if (event.pointerType === "touch") return false;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(CONTROL_SELECTOR)) return false;
      const b = band.getBoundingClientRect();
      if (event.clientX < b.left || event.clientX > b.right) return false;
      // Only where the cubes draw: a strip either side of the swarm's axis, not
      // the whole band, whose empty space above and below started the wait
      // (operator, 2026-10-13: "only trigger over the actual animation").
      const axis = b.top + axisY;
      if (Math.abs(event.clientY - axis) > SWARM_DRAWN_HALF_PX || event.clientY > b.bottom) return false;
      const cards = thread.querySelectorAll(".composer-root");
      const card = cards.length ? cards[cards.length - 1].getBoundingClientRect() : null;
      if (card && event.clientX >= card.left - CARD_CLEARANCE_PX && event.clientX <= card.right + CARD_CLEARANCE_PX) return false;
      return true;
    };
    const openAtLastPoint = () => {
      openTimerRef.current = null;
      setAnchorX(lastPointRef.current.x - band.getBoundingClientRect().left);
      setBoundary(thread);
      setOpen(true);
    };
    const onMove = (event: PointerEvent) => {
      if (isOverAnimation(event)) {
        cancelClose();
        lastPointRef.current = { x: event.clientX, y: event.clientY };
        // Only once the pointer has rested on it; leaving first cancels.
        if (!open && !openTimerRef.current) openTimerRef.current = setTimeout(openAtLastPoint, WORKING_ANIMATION_HOVER_OPEN_MS);
      } else {
        scheduleClose();
      }
    };
    const onLeave = () => scheduleClose();
    thread.addEventListener("pointermove", onMove, { passive: true });
    thread.addEventListener("pointerleave", onLeave);
    return () => {
      thread.removeEventListener("pointermove", onMove);
      thread.removeEventListener("pointerleave", onLeave);
    };
  }, [bandRef, enabled, on, open, axisY, cancelClose, scheduleClose]);

  useEffect(
    () => () => {
      cancelClose();
      cancelOpen();
    },
    [cancelClose, cancelOpen],
  );

  if (!enabled || !on) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        <span aria-hidden className="absolute h-0 w-0" style={{ left: anchorX, top: axisY }} />
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="center"
        // Over the swarm itself (operator, 2026-10-13: "put the working animation popup
        // over the actual animation - not above it"): centred where the pointer rests and
        // on the swarm's axis, kept inside the thread so it never covers the sidebar.
        sideOffset={-halfHeight}
        collisionBoundary={boundary}
        collisionPadding={8}
        ref={(node) => {
          if (node && node.offsetHeight > 0 && Math.round(node.offsetHeight / 2) !== halfHeight) {
            setHalfHeight(Math.round(node.offsetHeight / 2));
          }
        }}
        className="w-auto p-2"
        data-working-animation-popup
        // A passive hover toggle: never owns focus or suppresses composer Escape-to-stop.
        holdFocus={false}
        // A hover pop-up must not take the caret out of the chat input.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={() => {
          overPopupRef.current = true;
          cancelClose();
        }}
        onPointerLeave={() => {
          overPopupRef.current = false;
          scheduleClose();
        }}
      >
        <label className="flex cursor-pointer items-center gap-3 px-1">
          <span className="flex flex-col">
            <span className="text-sm font-medium text-foreground">Working animation</span>
            <span className="text-xs text-muted-foreground">You can turn it back on in Chat settings › All chats.</span>
          </span>
          <Switch
            checked={on}
            aria-label="Working animation"
            onCheckedChange={(next) => {
              setOn(next);
              if (!next) {
                overPopupRef.current = false;
                setOpen(false);
              }
            }}
          />
        </label>
      </PopoverContent>
    </Popover>
  );
}
