import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { getChatProjectAdoptionState } from "@/lib/chat-project-adoption";
import { appRailEntryKey, type AppRailEntry } from "./app-rail-types";
import "./rail-hold.css";

/**
 * How long after a chat press (e.g. from the chat list) a leftward pointer move
 * toward the ribbon keeps the middle group still before settling if the pointer
 * stops outside the strip.
 */
const APPROACH_WINDOW_MS = 1_500;
const APPROACH_IDLE_MS = 350;

function setIframeShield(on: boolean): void {
  if (typeof document === "undefined") return;
  if (on) document.documentElement.dataset.appRailHoldShield = "true";
  else delete document.documentElement.dataset.appRailHoldShield;
}

/**
 * Holds the vertical places of entries in the rail's middle group while a mouse
 * pointer rests on (or is actively approaching) the strip, so a passing
 * (unpinned) project or project-scoped page appearing or leaving cannot shift
 * pinned entries ±70 px under the pointer.
 *
 * Returns `live` itself when nothing needs to be deferred.
 *
 * - Entries still present in `live` update in place (`here`, `current`, counts,
 *   names, looks) without changing slot.
 * - Pure reorders (identical key set, e.g. drag drop) apply at once.
 * - A departing `passing` entry is replaced in place if another `passing` entry
 *   replaces it (0 px shift), or kept unlit (`here: false, current: false`) in
 *   its slot until the pointer leaves; pressing it still selects that project.
 * - A departing `page` entry (hidden by a project switch) holds its slot unlit
 *   until the pointer leaves; explicit edits happen outside `<nav>` (in a
 *   portalled menu) or clear the hold directly.
 * - A new entry inserted above existing entries waits until the pointer leaves;
 *   an entry appended at the end shows at once.
 */
export function holdRailMiddle(
  shown: readonly AppRailEntry[],
  live: readonly AppRailEntry[],
): readonly AppRailEntry[] {
  if (shown.length === 0) return live;
  const liveByKey = new Map(live.map((entry) => [appRailEntryKey(entry), entry]));
  const shownKeys = new Set(shown.map(appRailEntryKey));

  // Same set of entries (for example an explicit drag reorder): apply at once.
  if (shown.length === live.length && live.every((entry) => shownKeys.has(appRailEntryKey(entry)))) {
    return live;
  }

  const incomingPassing = live.find((entry) => entry.passing && !shownKeys.has(appRailEntryKey(entry))) ?? null;
  let swappedPassing = false;
  const result: AppRailEntry[] = [];

  for (const prev of shown) {
    const key = appRailEntryKey(prev);
    const next = liveByKey.get(key);
    if (next) {
      result.push(next);
    } else if (prev.passing) {
      if (incomingPassing && !swappedPassing) {
        swappedPassing = true;
        result.push(incomingPassing);
      } else {
        result.push({ ...prev, here: false, current: false });
      }
    } else if (prev.kind === "page") {
      result.push({ ...prev, here: false, current: false });
    }
  }

  const keptKeys = new Set(result.map(appRailEntryKey));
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

  const unchanged =
    result.length === live.length &&
    result.every((entry, index) => entry === live[index]);
  return unchanged ? live : result;
}

/**
 * Keeps the desktop app rail's middle group vertically stable while a mouse
 * pointer is on the strip, or is moving leftward toward it right after a chat
 * press from the chat list while project adoption is in flight.
 *
 * Nothing is held until a rail with everything read (`loaded`) has been on screen. The entries come from several
 * reads that answer one by one, and a pointer resting on the strip through a load or reload would otherwise keep the
 * first few and leave out all that arrives above them, though nobody has seen them in any place yet.
 *
 * Touch pointers and the phone drawer (`enabled === false`) do not hold: touch
 * has no resting cursor travelling across the strip, and drawer actions update
 * or close the drawer directly.
 *
 * Settles immediately when the pointer leaves the strip (including onto a
 * sandboxed/out-of-process tab iframe or outside the viewport), moves away to
 * the right, stops outside the strip, clicks outside the strip (e.g. closing a
 * portalled menu), presses a key, or the window blurs or hides.
 */
export function useRailHold(
  navRef: RefObject<HTMLElement | null>,
  live: readonly AppRailEntry[],
  enabled: boolean,
  loaded: boolean,
): { entries: AppRailEntry[]; flush: () => void } {
  const [holding, setHolding] = useState(false);
  const [flushVersion, setFlushVersion] = useState(0);
  const onScreenRef = useRef<readonly AppRailEntry[]>(live);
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

  const entries = useMemo<readonly AppRailEntry[]>(() => {
    if (!enabled || !holding || !drawnWholeRef.current || lastFlushRef.current !== flushVersion) return live;
    return holdRailMiddle(onScreenRef.current, live);
  }, [enabled, flushVersion, holding, live]);

  const deferred = enabled && holding && entries !== live;

  useLayoutEffect(() => {
    lastFlushRef.current = flushVersion;
    onScreenRef.current = entries;
    if (loaded) drawnWholeRef.current = true;
    setIframeShield(deferred);
  }, [deferred, entries, flushVersion, loaded]);

  useEffect(() => () => setIframeShield(false), []);

  return { entries: entries as AppRailEntry[], flush };
}
