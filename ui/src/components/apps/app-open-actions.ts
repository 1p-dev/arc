import { offerChatDraft } from "@/lib/chat-draft-handoff";
import { APP_PORT_KINDS } from "./app-frame-protocol";
import { appOpenPath, readAppOpen, type AppOpenAsk } from "./app-open";

/**
 * What the page does with an ask it has allowed (`app-open.ts`), by where the app is shown.
 *
 * - On a page or in a panel tab, Arc goes there in this window: a chat opens in the main pane and the tab stays open.
 *   A chat's `draft` joins the chat's composer draft first (`chat-draft-handoff.ts`), for the person to send.
 * - In a window of its own, the ask goes to the Arc window that opened it, which takes it as its own (focused, and
 *   checked again by shape), or, when there is none (a bookmark, or that window closed), to a new tab of Arc.
 *
 * What a window can do without the person's hand is what the opener has already settled (`createAppOpener`): an ask
 * reaches here only while the page has user activation, asked again when its check answers, so `window.open` below
 * runs only inside the activation that lets it, never after a slow check has let it lapse. `opener.focus()` is a
 * request the browser may ignore for another window; the main window takes the ask by its message either way.
 */

/** The message an app's window posts to the Arc window that opened it. Same origin only, both ways. */
export const APP_WINDOW_OPEN_MESSAGE = "player-one-app-window:open";

export function openInThisWindow(ask: AppOpenAsk, navigate: (path: string) => void): void {
  if (ask.draft !== undefined) offerChatDraft(ask.ref, ask.draft);
  navigate(appOpenPath(ask));
}

/** Hands the ask to the Arc window that opened this one, or opens Arc in a new tab at it. */
export function openFromAppWindow(ask: AppOpenAsk, win: Window = window): void {
  let opener: Window | null = null;
  try {
    opener = win.opener && !win.opener.closed && win.opener.location.origin === win.location.origin ? (win.opener as Window) : null;
  } catch {
    // Another origin's window: never posted to.
    opener = null;
  }
  if (opener) {
    opener.postMessage({ type: APP_WINDOW_OPEN_MESSAGE, ask }, win.location.origin);
    opener.focus();
    return;
  }
  if (ask.draft !== undefined) offerChatDraft(ask.ref, ask.draft, win);
  win.open(appOpenPath(ask), "_blank");
}

/**
 * The ask an app window posted, as the main window reads it: from this same origin and from a window, and of exactly
 * the shape the port carries (`readAppOpen`), so nothing else on the origin can steer the person somewhere else.
 */
export function readAppWindowOpen(event: MessageEvent, origin: string): AppOpenAsk | null {
  if (event.origin !== origin || !event.source) return null;
  const data = event.data as { type?: unknown; ask?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== APP_WINDOW_OPEN_MESSAGE || Object.keys(data).length !== 2) return null;
  const ask = data.ask as Record<string, unknown> | null;
  if (!ask || typeof ask !== "object") return null;
  return readAppOpen({ t: APP_PORT_KINDS.open, ...ask });
}
