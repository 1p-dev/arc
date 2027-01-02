import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { applyChatTextSizeMirror } from "./lib/chat-text-size";
import { markInstalledApp, markStatusBar } from "./lib/installed-app";
import { listenForInstallOffer } from "./lib/install-prompt";
import { listenForSignOut } from "./lib/forget-typing";
import { markPageHidden } from "./lib/page-hidden";
import { markPhoneFrameHeight } from "./mobile/frame-height";
import { migrateLegacyBrowserStorage } from "./lib/legacy-browser-storage";
import { holdItemWindowEarly } from "./components/chat-items/item-window-hold";
import { AppCrashScreen } from "./components/AppCrashScreen";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { relayPlatformReauth } from "./lib/platform-reauth";
import "./index.css";

// Before the first render: suppress CSS animations and transitions while the
// page is hidden so removed rows are not retained on an unticking timeline
// (lib/page-hidden.ts, index.css).
markPageHidden();
// Before the first render: the installed app's class (index.css, #873), and what
// the iPhone's status bar asks of the page (lib/installed-app.ts).
markInstalledApp();
// Before anything renders: the browser offers an install once, early (A-1124-17).
listenForInstallOffer();
markStatusBar();
// And the phone's frame sized from the screen in an iPhone's Home Screen app, under whichever status-bar style the
// icon was added with (mobile/frame-height.ts).
markPhoneFrameHeight();
// And the chat's text size this browser last saw, so a chat never paints at the default first (lib/chat-text-size.ts).
applyChatTextSizeMirror();
// And drafts and the outbox an older build stored under its own names, moved
// before anything lists them (lib/legacy-browser-storage.ts).
migrateLegacyBrowserStorage();

// And what a person typed into a card and never sent goes when they sign out, in any window (lib/forget-typing.ts).
listenForSignOut();
// And the window of one card or to-do list takes its hold on it, so that a reload does not send the item back to the chat
// (components/chat-items/item-window-hold.ts).
holdItemWindowEarly(window.location);

const rootEl = document.getElementById("root")!;
// A backup re-check's sign-in window, back from the auth server: it hands the
// answer to the page that asked and closes (lib/platform-reauth.ts). When the
// browser keeps it open, it says so, and the app never starts in it.
if (relayPlatformReauth()) {
  createRoot(rootEl).render(
    <p className="p-6 text-sm text-muted-foreground">You can close this window and go back to Arc.</p>,
  );
} else {
  // The last boundary: without it an uncaught render error blanks the whole app,
  // which an installed PWA can only escape by restarting (see AppCrashScreen).
  createRoot(rootEl).render(
    <ErrorBoundary label="app" fallback={<AppCrashScreen />}>
      <App />
    </ErrorBoundary>,
  );
}

// Dismiss the inline boot splash (#app-loader in index.html) once the app shell
// has mounted. This MUST live in the bundle (served under script-src 'self'),
// not an inline <script>: mai serves a CSP that pins inline-script hashes and
// silently blocks any whose hash drifts. When the splash's old inline removal
// script got blocked, #app-loader stayed on top at max z-index and swallowed
// every click. Bundle code is unaffected by that restriction.
function dismissBootSplash(): void {
  const loader = document.getElementById("app-loader");
  if (!loader) return;
  // The class sets pointer-events:none immediately (unblocking the UI) plus a
  // short fade + zoom-away; both the class and its styles live in index.html.
  loader.classList.add("app-loader--hidden");
  const remove = () => loader.remove();
  loader.addEventListener("transitionend", remove, { once: true });
  window.setTimeout(remove, 400); // fallback if transitionend never fires
}

if (rootEl.childElementCount > 0) {
  dismissBootSplash();
} else {
  const splashObserver = new MutationObserver(() => {
    if (rootEl.childElementCount > 0) {
      splashObserver.disconnect();
      dismissBootSplash();
    }
  });
  splashObserver.observe(rootEl, { childList: true });
}
