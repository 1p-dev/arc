import { createContext, useContext, useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/**
 * Where Share and the Chat settings gear stand (Frank, 2026-11-13: "lets move the info and the 3 dots back to the top
 * left bar, and leave this new control just for share and settings"; private-repo/1p/tasks/
 * chat-controls-strip-beside-the-input.md). Information and the actions ⋮ always stand in the conversation's top-left
 * bar (ChatHeaderControls in Thread's `topLeft`); only these two move with the width:
 *
 * - `strip`: one column just outside the input's right edge, centred on the input's height: Share above the gear, two
 *   of the shell's 32px round buttons.
 * - `menu`: where there is no room beside the input (a phone, the narrow chat beside tabs, a narrow window), "Share…"
 *   and "Chat settings…" lead the top-left ⋮'s menu instead, and the ⋮ wears Share's red mark while the chat shares.
 *
 * Thread decides which (it knows the input's column and measures its own width), lays the strip's target over the
 * composer's column (ChatControlsDock) and says both through this context; ChatHeaderControls, which stands in the
 * top-left bar, portals the strip into that target, so one component keeps every control's state. The input itself
 * is untouched: the dock is laid over the composer's column, never inside it.
 */
export type ChatControlsPlacement = "strip" | "menu";

export type ChatControlsDockState = {
  placement: ChatControlsPlacement;
  /** The strip's box beside the input, once Thread has drawn it. */
  target: HTMLElement | null;
};

/** The thread's dock for the strip; null outside a Thread (the Sidekick bar, a test, a gallery without one). */
export const ChatControlsDockContext = createContext<ChatControlsDockState | null>(null);

/** Where the strip stands, and whether there is one: null outside a Thread, where Share and the gear go in the ⋮. */
export function useChatControlsDock(): ChatControlsDockState | null {
  return useContext(ChatControlsDockContext);
}

/**
 * The composer's widest column and the inset from it to the input's edge: composer.tsx draws the centred composer
 * `px-3 w-full max-w-[795px] mx-auto` (Thread's `composerColumnClass` copies it for the agent strip and this dock).
 * Copies of composer.tsx's own literals, pinned to them by `chat-controls-dock.test.tsx`.
 */
export const COMPOSER_COLUMN_MAX_PX = 795;
const COMPOSER_INSET_PX = 12;
/**
 * The centred composer's foot: composer.tsx's bottom padding under the input (the band its footnote stands in). The
 * strip's foot stands on it, so the strip ends where the input ends. The home indicator's room is the shell's, below
 * the page (the desktop shell's foot on a tablet, the phone's frame on a phone), never the composer's.
 */
export const COMPOSER_FOOT = "2rem";
/** A read-only chat's note in place of the composer (Thread: `pb-3` under its line): the dock ends with its line. */
export const READ_ONLY_NOTE_FOOT = "0.75rem";

/** The custom property the dock's height is kept in: the input's current height, written from outside the input. */
export const CHAT_DOCK_HEIGHT_VAR = "--chat-controls-dock-h";

/**
 * Keeps the dock exactly as tall as the input box (`.composer-root`, or a read-only chat's note less its `pb-3`), so
 * the strip, centred in the dock, stays centred on the input as it grows while people type. The input is only
 * measured, never changed. The observer fires before paint, so the strip moves in the frame the input resized in; the
 * variable is written straight to the dock, with no render. 0 (jsdom, a hidden tab) is "not laid out": left as it was.
 */
export function useChatControlsDockHeight(dockRef: RefObject<HTMLElement | null>, readOnly: boolean): void {
  useLayoutEffect(() => {
    const dock = dockRef.current;
    const area = dock?.closest<HTMLElement>("[data-thread-composer-area]");
    if (!dock || !area) return;
    const selector = readOnly ? "[role=note]" : ".composer-root";
    let watched: Element | null = null;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => measure());
    function measure() {
      const found = area!.querySelector(selector);
      if (found !== watched) {
        if (watched) observer?.unobserve(watched);
        watched = found;
        if (watched) observer?.observe(watched);
      }
      if (!(found instanceof HTMLElement)) return;
      const pad = readOnly ? parseFloat(getComputedStyle(found).paddingBottom) || 0 : 0;
      const height = found.getBoundingClientRect().height - pad;
      if (height > 0) dock!.style.setProperty(CHAT_DOCK_HEIGHT_VAR, `${height}px`);
    }
    measure();
    return () => observer?.disconnect();
  }, [dockRef, readOnly]);
}

/** The strip: the shell's 32px round buttons, 8px out from the input's edge, and 12px clear of the thread's edge. */
export const CHAT_STRIP_WIDTH_PX = 32;
const CHAT_STRIP_GAP_PX = 8;
const CHAT_STRIP_CLEAR_PX = 12;

/**
 * The narrowest thread with room for the strip: the composer's widest column, centred, plus on each side the strip
 * and its gap less the input's own inset, and the 12px it keeps from the thread's edge. Both sides count because the
 * input stays centred: 795 + 2 x (8 + 32 + 12 - 12) = 875px. The strip is one button wide whatever it holds, so the
 * line is the same for two buttons as it was for four; only its height changed (64px, inside the input's own 88px, so
 * it no longer rises above the input). A thread under it puts Share and the gear in the ⋮ (a 1024px window with the
 * sidebar pinned, the chat beside tabs, a phone); one at or over it (1280 with the sidebar, any width from 875 with it
 * hidden) has the strip.
 */
export const CHAT_STRIP_MIN_THREAD_PX =
  COMPOSER_COLUMN_MAX_PX + 2 * (CHAT_STRIP_GAP_PX + CHAT_STRIP_WIDTH_PX + CHAT_STRIP_CLEAR_PX - COMPOSER_INSET_PX);

/**
 * Whether the element (the thread's composer area, its full width) has room for the strip. Measured, because the
 * sidebar, the panels and the window decide the thread's width, not the window alone. Before paint, so the first
 * frame already has the right form; the observer's later answers render in the frame the width changed in, as the
 * thread's outboard avatars do.
 */
export function useRoomForChatStrip(ref: RefObject<HTMLElement | null>): boolean {
  const [room, setRoom] = useState(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    // 0 is "not laid out" (jsdom, a hidden tab), not "no room": keep the last answer.
    const read = () => {
      const width = el.getBoundingClientRect().width;
      return width === 0 ? null : width >= CHAT_STRIP_MIN_THREAD_PX;
    };
    const first = read();
    if (first !== null) setRoom(first);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const next = read();
      if (next !== null) flushSync(() => setRoom(next));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return room;
}
