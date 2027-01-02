import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { getChatProjectAdoptionState } from "@/lib/chat-project-adoption";
import { appRailEntryKey, type AppRailEntry } from "./app-rail-types";
import "./rail-hold.css";

/**
 * How long after a chat press (e.g. from the chat list) a leftward pointer move
 * toward the ribbon keeps entries still before settling if the pointer stops
 * outside the strip.
 */
const APPROACH_WINDOW_MS = 1_500;
const APPROACH_IDLE_MS = 350;

function setIframeShield(on: boolean): void {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.dataset.appRailHoldShield = "true";
  else delete document.documentElement.dataset.appRailHoldShield;
}

/**
 * Holds the vertical places of entries in one zone while a mouse pointer rests
 * on (or is actively approaching) the strip, so a project-scoped page coming or
 * going with a project switch cannot shift neighbouring entries under the
 * pointer.
 *
 * Returns `live` itself when nothing needs to be deferred.
 *
 * - Entries still present in `live` update in place (`here`, `current`, counts,
 *   names, looks) without changing slot.
 * - A departing `page` entry (hidden by a project switch) holds its slot unlit
 *   (`here: false, current: false`) until the pointer leaves.
 * - In the top zone (`fillFromBottom = false`), a new entry inserted above
 *   existing entries waits until the pointer leaves; one appended at the end
 *   shows at once.
 * - In the bottom zone (`fillFromBottom = true`, anchored on the foot), a new
 *   entry inserted below existing entries waits until the pointer leaves; one
 *   prepended at the top shows at once.
 */
export function holdRailZone(
  shown: readonly AppRailEntry[],
  live: readonly AppRailEntry[],
  fillFromBottom = false,
): readonly AppRailEntry[] {
  if (shown.length === 0) return live;
  const liveByKey = new Map(live.map((entry) => [appRailEntryKey(entry), entry]));
  const shownKeys = new Set(shown.map(appRailEntryKey));

  // Same set of entries (for example an explicit reorder): apply at once.
  if (shown.length === live.length && live.every((entry) => shownKeys.has(appRailEntryKey(entry)))) {
    return live;
  }

  const kept: AppRailEntry[] = [];
  for (const prev of shown) {
    const key = appRailEntryKey(prev);
    const next = liveByKey.get(key);
    if (next) kept.push(next);
    else if (prev.kind === "page") kept.push({ ...prev, here: false, current: false });
  }

  const keptKeys = new Set(kept.map(appRailEntryKey));
  const result = [...kept];

  if (fillFromBottom) {
    const firstKeptLiveIndex = live.findIndex((entry) => keptKeys.has(appRailEntryKey(entry)));
    const prepend: AppRailEntry[] = [];
    const limit = firstKeptLiveIndex < 0 ? live.length : firstKeptLiveIndex;
    for (let i = 0; i < limit; i += 1) {
      const entry = live[i]!;
      if (!keptKeys.has(appRailEntryKey(entry))) {
        prepend.push(entry);
        keptKeys.add(appRailEntryKey(entry));
      }
    }
    result.unshift(...prepend);
  } else {
    const lastKeptLiveIndex = live.reduce(
      (last, entry, index) => (keptKeys.has(appRailEntryKey(entry)) ? index : last),
      -1,
    );
    for (let i = lastKeptLiveIndex + 1; i < live.length; i += 1) {
      const entry = live[i]!;
      if (!keptKeys.has(appRailEntryKey(entry))) {
        result.push(entry);
        keptKeys.add(appRailEntryKey(entry));
      }
    }
  }

  const unchanged =
    result.length === live.length &&
    result.every((entry, index) => entry === live[index]);
  return unchanged ? live : result;
}

export interface HeldRailZones {
  top: readonly AppRailEntry[];
  bottom: readonly AppRailEntry[];
}

/** Holds project-scoped pages across both zones; pure reorders (including cross-zone) apply at once. */
export function holdRailZones(shown: HeldRailZones, live: HeldRailZones): HeldRailZones {
  const shownAll = [...shown.top, ...shown.bottom];
  const liveAll = [...live.top, ...live.bottom];
  if (shownAll.length === liveAll.length) {
    const shownKeys = new Set(shownAll.map(appRailEntryKey));
    if (liveAll.every((entry) => shownKeys.has(appRailEntryKey(entry)))) return live;
  }
  const top = holdRailZone(shown.top, live.top, false);
  const bottom = holdRailZone(shown.bottom, live.bottom, true);
  return top === live.top && bottom === live.bottom ? live : { top, bottom };
}

/**
 * Keeps the desktop app rail's two movable zones vertically stable while a
 * mouse pointer is on the strip, or is moving leftward toward it right after a
 * chat press from the chat list while project adoption is in flight.
 *
 * Nothing is held until a rail with everything read (`loaded`) has been on
 * screen. Touch pointers and the phone drawer (`enabled === false`) do not
 * hold.
 */
export function useRailHold(
  navRef: RefObject<HTMLElement | null>,
  live: HeldRailZones,
  enabled: boolean,
  loaded: boolean,
): { top: AppRailEntry[]; bottom: AppRailEntry[]; flush: () => void } {
  const [holding, setHolding] = useState(false);
  const [flushVersion, setFlushVersion] = useState(0);
  const onScreenRef = useRef<HeldRailZones>(live);
  const lastFlushRef = useRef(0);
  // Set after the draw, not during it: what the last read brings must itself be drawn, not held.
  const drawnWholeRef = useRef(false);

  useEffect(() => {
    if (!enabled) {
      setIframeShield(false);
      setHolding(false);
      return;
    }

    let onRail = false;
    let approaching = false;
    let lastClientX: number | null = null;
    let approachTimer: ReturnType<typeof setTimeout> | null = null;

    const clearApproachTimer = () => {
      if (approachTimer !== null) {
        clearTimeout(approachTimer);
        approachTimer = null;
      }
    };

    const sync = () => {
      const next = onRail || approaching;
      if (!next) setIframeShield(false);
      setHolding((was) => (was === next ? was : next));
    };

    const settle = () => {
      clearApproachTimer();
      onRail = false;
      approaching = false;
      sync();
    };

    const isInsideNav = (target: EventTarget | null) =>
      target instanceof Node && navRef.current?.contains(target) === true;

    const adoptionActive = () => {
      const state = getChatProjectAdoptionState();
      return (
        state.pendingCount > 0 ||
        (state.lastChatPressAt > 0 && Date.now() - state.lastChatPressAt <= APPROACH_WINDOW_MS)
      );
    };

    // Keep pointerover separate from pointermove so crossing DOM boundaries
    // while moving left toward the rail never updates lastClientX before
    // pointermove measures the horizontal delta.
    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (isInsideNav(event.target)) {
        clearApproachTimer();
        onRail = true;
        approaching = false;
      } else {
        onRail = false;
      }
      sync();
    };

    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      if (isInsideNav(event.target)) {
        clearApproachTimer();
        onRail = true;
        approaching = false;
        lastClientX = event.clientX;
        sync();
        return;
      }
      onRail = false;
      const movingLeft = lastClientX !== null && event.clientX < lastClientX;
      const movingRight = lastClientX !== null && event.clientX > lastClientX + 2;
      lastClientX = event.clientX;
      if (movingLeft && adoptionActive()) {
        approaching = true;
        clearApproachTimer();
        approachTimer = setTimeout(() => {
          approachTimer = null;
          approaching = false;
          sync();
        }, APPROACH_IDLE_MS);
      } else if (movingRight) {
        clearApproachTimer();
        approaching = false;
      }
      sync();
    };

    const onPointerDownOrClick = (event: MouseEvent) => {
      if ("pointerType" in event && (event as PointerEvent).pointerType === "touch") return;
      lastClientX = event.clientX;
      if (isInsideNav(event.target)) {
        clearApproachTimer();
        onRail = true;
        approaching = false;
        sync();
      } else {
        settle();
      }
    };

    const onNavPointerLeave = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      onRail = false;
      sync();
    };

    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const next = event.relatedTarget;
      const leftDocumentOrFrame =
        next === null ||
        !(next instanceof Node) ||
        next.ownerDocument !== document ||
        (next instanceof Element && next.tagName === "IFRAME" && !navRef.current?.contains(next));
      if (leftDocumentOrFrame) settle();
    };

    const onHidden = () => {
      if (document.visibilityState === "hidden") settle();
    };

    const nav = navRef.current;
    const page = document.documentElement;
    const heard = { capture: true, passive: true };
    window.addEventListener("pointerover", onPointerOver, heard);
    window.addEventListener("pointermove", onPointerMove, heard);
    window.addEventListener("pointerdown", onPointerDownOrClick, heard);
    window.addEventListener("click", onPointerDownOrClick, heard);
    nav?.addEventListener("pointerleave", onNavPointerLeave);
    page.addEventListener("pointerleave", settle);
    document.addEventListener("pointerout", onPointerOut, heard);
    window.addEventListener("blur", settle);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("keydown", settle, heard);
    return () => {
      clearApproachTimer();
      setIframeShield(false);
      window.removeEventListener("pointerover", onPointerOver, heard);
      window.removeEventListener("pointermove", onPointerMove, heard);
      window.removeEventListener("pointerdown", onPointerDownOrClick, heard);
      window.removeEventListener("click", onPointerDownOrClick, heard);
      nav?.removeEventListener("pointerleave", onNavPointerLeave);
      page.removeEventListener("pointerleave", settle);
      document.removeEventListener("pointerout", onPointerOut, heard);
      window.removeEventListener("blur", settle);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("keydown", settle, heard);
    };
  }, [enabled, navRef]);

  const flush = useCallback(() => {
    setFlushVersion((version) => version + 1);
  }, []);

  const zones = useMemo<HeldRailZones>(() => {
    if (!enabled || !holding || !drawnWholeRef.current || lastFlushRef.current !== flushVersion) return live;
    return holdRailZones(onScreenRef.current, live);
  }, [enabled, flushVersion, holding, live]);

  const deferred = enabled && holding && zones !== live;

  useLayoutEffect(() => {
    lastFlushRef.current = flushVersion;
    onScreenRef.current = zones;
    if (loaded) drawnWholeRef.current = true;
    setIframeShield(deferred);
  }, [deferred, flushVersion, loaded, zones]);

  useEffect(() => () => setIframeShield(false), []);

  return { top: zones.top as AppRailEntry[], bottom: zones.bottom as AppRailEntry[], flush };
}
