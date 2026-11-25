import { useSyncExternalStore } from "react";

/**
 * The browser's offer to install the page as an app (A-1124-17): Chrome, Edge and Brave fire `beforeinstallprompt`
 * when the page is installable and not yet installed, and once; other browsers never do. It is held here from the
 * page's start (`main.tsx` calls `listenForInstallOffer`), so a control shown later can still use it, and it is
 * dropped once used or once the app is installed. Nothing here calls `preventDefault`: the browser's own install
 * entry (its address bar icon) stays as it is, and Arc only adds its own.
 *
 * An app's window names its own manifest (`AppWindowPage`), so the offer there is to install that app, not Arc.
 */

/** The parts of the event Arc uses: Chromium's `BeforeInstallPromptEvent`, which no standard type describes. */
export type InstallOfferEvent = Event & {
  prompt: () => Promise<unknown>;
  userChoice?: Promise<{ outcome: "accepted" | "dismissed" }>;
};

let offer: InstallOfferEvent | null = null;
const listeners = new Set<() => void>();
let listening = false;

function set(next: InstallOfferEvent | null): void {
  if (offer === next) return;
  offer = next;
  for (const listener of listeners) listener();
}

function isInstallOffer(event: Event): event is InstallOfferEvent {
  return typeof (event as Partial<InstallOfferEvent>).prompt === "function";
}

/** Starts holding the browser's install offer. Called once, as the page starts. */
export function listenForInstallOffer(win: Window = window): void {
  if (listening) return;
  listening = true;
  win.addEventListener("beforeinstallprompt", (event) => {
    if (isInstallOffer(event)) set(event);
  });
  win.addEventListener("appinstalled", () => set(null));
}

/**
 * Asks the browser to install, with its own dialog. The offer is spent either way: the browser makes a new one if the
 * page is still installable.
 */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const held = offer;
  if (!held) return "unavailable";
  set(null);
  try {
    await held.prompt();
    const choice = held.userChoice ? await held.userChoice : null;
    return choice?.outcome ?? "dismissed";
  } catch {
    return "unavailable";
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether the browser has offered to install the page now. */
export function useInstallOffer(): boolean {
  return useSyncExternalStore(subscribe, () => offer !== null, () => false);
}

/** For tests: forget the offer. */
export function resetInstallOfferForTests(): void {
  set(null);
}
