/**
 * The way back from an open Inbox entry to its list, the same from every door (Frank, 16 Dec 2026: "pressing the
 * backspace or the back button should move me back to the inbox list, and if i click the inbox tab it should put me
 * back to the list"):
 * - an open entry is its own history step, on the page (`/inbox/<entry>`) and in the panel (a same-URL step that
 *   carries the entry in `location.state`, so the page under the panel never sees a new path, query or hash);
 * - the entry's back arrow, the tray icon, the sidebar's Inbox row and Backspace all go back the way the browser's
 *   Back does: they pop that step rather than push another;
 * - the list comes back as it was left: its scroll and the row last opened, shown selected.
 */
import { useCallback, type MouseEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { openInbox, useInboxPanelState } from "@/lib/inbox/inbox-open";
import type { InboxView as InboxTab } from "@/lib/inbox/useInboxList";
import { INBOX_PATH, INBOX_TAB_SEGMENTS, inboxPathFor } from "./inbox-entry-seam";

/** `location.state` key on a page entry step: the tab its list was on, when it was opened from the list. */
export const PAGE_ENTRY_FROM_KEY = "inboxEntryFrom";
/** `location.state` key on the panel's entry step: the entry, its list's tab, and a mark unique to that step. */
export const PANEL_ENTRY_KEY = "inboxPanelEntry";

export type PanelEntryStep = { id: string; from: InboxTab; mark: number };

let nextMark = Date.now();
/** A mark no earlier step carries, so a stale step (left behind by a close, or kept over a reload) is never ours. */
export function newPanelStepMark(): number {
  nextMark += 1;
  return nextMark;
}

function stateRecord(state: unknown): Record<string, unknown> | null {
  return state && typeof state === "object" ? (state as Record<string, unknown>) : null;
}

export function panelStepOf(state: unknown): PanelEntryStep | null {
  const step = stateRecord(state)?.[PANEL_ENTRY_KEY];
  if (!step || typeof step !== "object") return null;
  const { id, from, mark } = step as Partial<PanelEntryStep>;
  return typeof id === "string" && typeof mark === "number" ? { id, from: from ?? "waiting", mark } : null;
}

export function pageEntryFromOf(state: unknown): InboxTab | null {
  const from = stateRecord(state)?.[PAGE_ENTRY_FROM_KEY];
  return from === "waiting" || from === "history" || from === "others" ? from : null;
}

/** `/inbox/<entry>`: the page with an entry open (`history` and `others` are tabs, never entries). */
export function isInboxEntryPath(pathname: string): boolean {
  if (!pathname.startsWith(`${INBOX_PATH}/`)) return false;
  const segment = pathname.slice(INBOX_PATH.length + 1).replace(/\/$/, "");
  return segment !== "" && !segment.includes("/") && segment !== INBOX_TAB_SEGMENTS.history && segment !== INBOX_TAB_SEGMENTS.others;
}

/**
 * Back to the page's list from an entry on the page, or null when the page has no entry open. Opened from the list,
 * it pops the entry's step (the list it left comes back); opened straight from a link, it replaces the step with the
 * list, so Back never returns to the entry just closed.
 */
export function useInboxPageToList(): (() => void) | null {
  const location = useLocation();
  const navigate = useNavigate();
  const onEntry = isInboxEntryPath(location.pathname);
  const from = pageEntryFromOf(location.state);
  const toList = useCallback(() => {
    if (from) navigate(-1);
    else navigate(inboxPathFor({ tab: "waiting" }), { replace: true });
  }, [from, navigate]);
  return onEntry ? toList : null;
}

/**
 * The sidebar's Inbox row, pressed with an entry open: back to that entry's list where it is open, the panel's
 * (`openInbox()` takes the panel to its list, popping the entry's step) or the page's (popping `/inbox/<entry>`).
 * True when it went back, so the row does not also navigate; false for any other press (a modifier, a new tab).
 */
export function useInboxRowToList(): (event: MouseEvent<HTMLElement>) => boolean {
  const panel = useInboxPanelState();
  const location = useLocation();
  const toPageList = useInboxPageToList();
  return (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
    if (panel.open && panelStepOf(location.state)) {
      openInbox();
      return true;
    }
    if (toPageList) {
      toPageList();
      return true;
    }
    return false;
  };
}

/**
 * Whether a Backspace should go back to the list: never from where text is edited, empty or not (the classic accident
 * is deleting the last letter and pressing once more), never with a modifier held or mid-composition (IME), never once
 * something else has taken the key, and never from inside another dialog or menu over the Inbox.
 */
export function backspaceGoesBack(event: KeyboardEvent, inboxRoot: Element | null): boolean {
  if (event.key !== "Backspace") return false;
  if (event.defaultPrevented || event.repeat) return false;
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (target && isEditable(target)) return false;
  const layer = target?.closest('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]') ?? null;
  if (layer && !(inboxRoot && layer.contains(inboxRoot))) return false;
  return true;
}

const NON_TEXT_INPUTS = new Set(["button", "checkbox", "radio", "range", "color", "file", "image", "reset", "submit"]);

function isEditable(el: Element): boolean {
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) return true;
  if (el instanceof HTMLInputElement) return !NON_TEXT_INPUTS.has(el.type);
  if ((el as HTMLElement).isContentEditable) return true;
  // jsdom has no isContentEditable; a contenteditable ancestor (the composer's editor) is caught here too.
  return Boolean(el.closest('[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"]'));
}

/** The element that scrolls the list: the panel's own scroller, or the page's frame. */
export function scrollerOf(el: Element | null): HTMLElement | null {
  for (let node = el?.parentElement ?? null; node; node = node.parentElement) {
    if (node.classList.contains("overflow-y-auto") || node.classList.contains("overflow-auto")) return node;
    const overflowY = typeof getComputedStyle === "function" ? getComputedStyle(node).overflowY : "";
    if (overflowY === "auto" || overflowY === "scroll") return node;
  }
  return null;
}
