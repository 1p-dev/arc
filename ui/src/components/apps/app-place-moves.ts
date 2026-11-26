import { APP_WINDOW_FEATURES, appPageHref, appWindowHref, type AppAddress } from "@/lib/app-routes";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import type { AppShownPlace } from "./useAppSession";

/**
 * Where an app can be shown, and how the app menu moves it between them (A-1123-01; Frank, 25 Nov 2026, 15:00: "3
 * places where an app can show (pane, page, browser) - ... an icon that they all have that has a dropdown"). Pure apart
 * from the window it is given, so the tests hand in their own.
 *
 * - **Beside the chat** (the preview pane): the app's tab is opened beside its chat, and Arc shows that chat.
 * - **As a page**: Arc goes to the app's page, `/apps/arc/<name>`, at the view the app shows.
 * - **In its own window**: a pop-out window at the app's window route, at the same view, on the same chat.
 *
 * A move from a window goes to the Arc window that opened it, when it is still there and of this origin (as an app's
 * own opens do, `app-open-actions.ts`), and the window then closes; with none, Arc opens in a new tab. A move from a
 * page or a tab happens in this window. Either way the old place closes, so the app is in one place at a time.
 */
export type AppPlaceMove = "panel" | "page" | "window";

export const APP_PLACE_LABEL: Record<AppPlaceMove, string> = {
  panel: "Beside the chat",
  page: "As a page",
  window: "In its own window",
};

/** The place an app is shown in now, in the menu's words. */
export function currentPlace(place: AppShownPlace): AppPlaceMove {
  return place === "panel" ? "panel" : place === "window" ? "window" : "page";
}

/** The app's page at a view, or null when the address is not an app's. */
export function appPageAt(address: AppAddress, view: string): string | null {
  const page = appPageHref(address);
  return page ? `${page}${view ? `?${view}` : ""}` : null;
}

/** The Arc window that opened this one, when it is open and of this origin; else null. */
export function sameOriginOpener(win: Window): Window | null {
  try {
    return win.opener && !win.opener.closed && win.opener.location.origin === win.location.origin ? (win.opener as Window) : null;
  } catch {
    return null;
  }
}

/** Opens the app in a window of its own, at `view`, on `chat`. False when the browser refused the window. */
export function openAppWindow(address: AppAddress, view: string, chat: string | null | undefined, win: Window = window): boolean {
  const href = appWindowHref(address, view, chat);
  // Not `noopener`: the window hands what the app asks to open back to this one (`app-open-actions.ts`).
  return href ? win.open(href, "_blank", APP_WINDOW_FEATURES) !== null : false;
}

/**
 * Goes to `path` in the main Arc window: here, for a page or a tab (`navigate`); for a window, in the Arc window that
 * opened it, which this window then leaves to, else in a new tab of Arc.
 */
export function goInMainWindow(path: string, from: AppShownPlace, navigate: (path: string) => void, win: Window = window): void {
  if (from !== "window") {
    navigate(path);
    return;
  }
  const opener = sameOriginOpener(win);
  if (opener) {
    opener.location.assign(path);
    opener.focus();
  } else {
    win.open(path, "_blank");
  }
  win.close();
}

/** The chat beside which the app's tab opens, as Arc shows it. */
export function chatPath(sessionKey: string): string {
  return chatPathForSessionKey(sessionKey);
}
