import { useEffect } from "react";

const DEFAULT_MESSAGE = "You have unsaved changes. Leave this page and discard them?";

/**
 * Warn before a dirty editor is abandoned through a browser unload or an
 * ordinary same-tab link. BrowserRouter does not expose the data-router
 * blocker API, so link interception covers the app's declarative navigation
 * without changing the global router.
 */
export function useUnsavedChangesWarning(
  enabled: boolean,
  message = DEFAULT_MESSAGE,
): void {
  useEffect(() => {
    if (!enabled) return;

    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };

    const warnBeforeLinkNavigation = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }

      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download")) return;
      if (anchor.target && anchor.target !== "_self") return;

      const destination = new URL(anchor.href, window.location.href);
      if (destination.href === window.location.href) return;
      if (window.confirm(message)) return;

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    window.addEventListener("beforeunload", warnBeforeUnload);
    document.addEventListener("click", warnBeforeLinkNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", warnBeforeUnload);
      document.removeEventListener("click", warnBeforeLinkNavigation, true);
    };
  }, [enabled, message]);
}
