import { createContext, useContext, useLayoutEffect, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/**
 * Where the chat's own controls stand (Frank, 2026-11-13: "move this to a vertical strip on the right of the chat
 * input", "outside the chat input on the right of it"; private-repo/1p/tasks/chat-controls-strip-beside-the-input.md).
 *
 * - `strip`: one column just outside the input's right edge, its foot on the input's foot: information, the Chat
 *   settings gear, Share, then the actions menu, four of the shell's 32px round buttons.
 * - `fold`: where there is no room beside the input (a phone, the narrow chat beside tabs, a narrow window), one ⋮
 *   just above the input's right corner, in the room the "Start of reply" and jump pills keep, whose menu holds every
 *   control.
 *
 * Nothing of them floats over the top of the conversation any more. Thread decides which (it knows the input's
 * column and measures its own width) and says so through this context; ChatHeaderControls draws itself to match.
 * The input itself is untouched: the dock is laid over the composer's column, never inside it.
 */
export type ChatControlsPlacement = "strip" | "fold";

/** Which form the dock gave the controls; outside a dock (a test, a gallery), the strip. */
export const ChatControlsPlacementContext = createContext<ChatControlsPlacement>("strip");

/** Whether the chat's controls stand in the strip beside the input or fold into one ⋮ (ChatControlsDock). */
export function useChatControlsPlacement(): ChatControlsPlacement {
  return useContext(ChatControlsPlacementContext);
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
 * strip's foot stands on it, so the strip ends where the input ends.
 */
export const COMPOSER_FOOT = "calc(2rem + env(safe-area-inset-bottom, 0px))";
/** A read-only chat's note in place of the composer (Thread: `pb-3` under one 16px line): the strip ends with its line. */
export const READ_ONLY_NOTE_FOOT = "0.75rem";

/** The strip: the shell's 32px round buttons, 8px out from the input's edge, and 12px clear of the thread's edge. */
export const CHAT_STRIP_WIDTH_PX = 32;
const CHAT_STRIP_GAP_PX = 8;
const CHAT_STRIP_CLEAR_PX = 12;

/**
 * The narrowest thread with room for the strip: the composer's widest column, centred, plus on each side the strip
 * and its gap less the input's own inset, and the 12px it keeps from the thread's edge. Both sides count because the
 * input stays centred: 795 + 2 x (8 + 32 + 12 - 12) = 875px. A thread under it folds the controls (a 1024px window
 * with the sidebar pinned, the chat beside tabs, a phone); one at or over it (1280 with the sidebar, any width from
 * 875 with it hidden) has the strip.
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

/**
 * The menu and the information panel hang above their trigger and run to its left, since nothing is below the input
 * and the strip stands at the thread's right: the panel's right edge 8px past the trigger's, so the nub on the
 * trigger lands on its flat edge rather than its rounded corner, and 8px inside the window (as the corner's popups,
 * CORNER_POPUP_PLACEMENT, mirrored upwards).
 */
export const CHAT_CONTROLS_POPUP_PLACEMENT = {
  side: "top",
  align: "end",
  alignOffset: -8,
  collisionPadding: 8,
  arrowPadding: 6,
} as const;
