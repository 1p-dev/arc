import { useLayoutEffect } from "react";
import { usePresentation } from "@/contexts/PresentationContext";
import {
  SIDEKICK_THEME_ATTR,
  SIDEKICK_TITLEBAR_ATTR,
  SIDEKICK_WINDOW_STATE_EVENT,
  collectSidekickRegions,
  postSidekickRegions,
  postSidekickTheme,
  readResolvedTheme,
  type SidekickHostWindow,
  type SidekickTheme,
} from "@/lib/sidekick-desktop-window";

const BODY_OBSERVE_ATTRIBUTES = [
  "class",
  "style",
  "hidden",
  "inert",
  "aria-hidden",
  "data-state",
  "data-sidebar-state",
  "data-shell-rail-place",
  "data-shell-corner-mode",
];

/**
 * Coordinates the Sidekick desktop window titlebar contract when the document
 * opened with `?presentation=desktop`. Does nothing in a normal browser.
 */
export function SidekickWindowBridge() {
  const { desktop } = usePresentation();

  useLayoutEffect(() => {
    if (!desktop) return;
    const doc = document;
    const win = window as SidekickHostWindow;
    const root = doc.documentElement;

    root.setAttribute(SIDEKICK_TITLEBAR_ATTR, "1");
    win.__sidekickRegionsOwned = true;

    let lastTheme: SidekickTheme | null = null;
    let lastRegionsJson = "";
    let rafId: number | null = null;

    const syncTheme = (force = false) => {
      const theme = readResolvedTheme(doc);
      if (root.getAttribute(SIDEKICK_THEME_ATTR) !== theme) {
        root.setAttribute(SIDEKICK_THEME_ATTR, theme);
      }
      if (force || theme !== lastTheme) {
        lastTheme = theme;
        postSidekickTheme(win, theme);
      }
    };

    const syncRegions = (force = false) => {
      const message = collectSidekickRegions(doc, win);
      const serialized = JSON.stringify(message);
      if (force || serialized !== lastRegionsJson) {
        lastRegionsJson = serialized;
        postSidekickRegions(win, message);
      }
    };

    const scheduleRegions = () => {
      if (rafId !== null) return;
      if (typeof win.requestAnimationFrame === "function") {
        rafId = win.requestAnimationFrame(() => {
          rafId = null;
          syncRegions();
        });
      } else {
        syncRegions();
      }
    };

    const onWindowState = () => {
      syncTheme(true);
      syncRegions(true);
    };

    syncTheme(true);
    syncRegions(true);

    const rootObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((records) => {
            if (records.some((r) => r.attributeName === "class")) {
              syncTheme();
            }
            if (records.some((r) => r.attributeName !== "class")) {
              scheduleRegions();
            }
          });
    rootObserver?.observe(root, {
      attributes: true,
      attributeFilter: [
        "class",
        "style",
        "data-sidekick-window",
        "data-sidekick-fullscreen",
        "data-sidekick-tight",
        "data-sidekick-peeking",
      ],
    });

    const domObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            scheduleRegions();
          });
    if (doc.body) {
      domObserver?.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: BODY_OBSERVE_ATTRIBUTES,
      });
    }

    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            scheduleRegions();
          });
    resizeObserver?.observe(root);

    win.addEventListener("resize", scheduleRegions);
    win.addEventListener(SIDEKICK_WINDOW_STATE_EVENT, onWindowState);

    return () => {
      if (rafId !== null && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
      }
      rootObserver?.disconnect();
      domObserver?.disconnect();
      resizeObserver?.disconnect();
      win.removeEventListener("resize", scheduleRegions);
      win.removeEventListener(SIDEKICK_WINDOW_STATE_EVENT, onWindowState);
      root.removeAttribute(SIDEKICK_TITLEBAR_ATTR);
      root.removeAttribute(SIDEKICK_THEME_ATTR);
      delete win.__sidekickRegionsOwned;
    };
  }, [desktop]);

  return null;
}
