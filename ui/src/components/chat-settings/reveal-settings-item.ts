import { useEffect, type RefObject } from "react";

/** How long the setting an address names stays marked once it is in view. */
export const SETTINGS_ITEM_MARK_MS = 2500;
/** How long a page may take to draw the setting (its code loads on first open, then it reads the chat's settings). */
const SETTINGS_ITEM_WAIT_MS = 10_000;

/**
 * Brings the setting an address names into view on the open page and marks it for a moment
 * (`data-settings-item-target`, which the row styles), so a link from a notice or a card lands on the very setting it
 * is about (A-1126-39). A page draws its settings late (lazy code, then a read), so it waits for the item to appear.
 */
export function useRevealSettingsItem(container: RefObject<HTMLElement | null>, item: string | null, pageKey: string) {
  useEffect(() => {
    if (!item) return;
    // The page's own box when it is drawn; the whole page until then, as a dialog's content can mount after this runs.
    const root: ParentNode & Node = container.current ?? document.body;
    let markTimer: ReturnType<typeof setTimeout> | undefined;
    const find = () => root.querySelector<HTMLElement>(`[data-settings-item="${item}"]`);
    const reveal = (el: HTMLElement) => {
      el.scrollIntoView?.({ block: "center" });
      el.setAttribute("data-settings-item-target", "");
      markTimer = setTimeout(() => el.removeAttribute("data-settings-item-target"), SETTINGS_ITEM_MARK_MS);
    };
    const now = find();
    if (now) {
      reveal(now);
      return () => clearTimeout(markTimer);
    }
    const observer = new MutationObserver(() => {
      const el = find();
      if (!el) return;
      observer.disconnect();
      reveal(el);
    });
    observer.observe(root, { childList: true, subtree: true });
    const giveUp = setTimeout(() => observer.disconnect(), SETTINGS_ITEM_WAIT_MS);
    return () => {
      observer.disconnect();
      clearTimeout(giveUp);
      clearTimeout(markTimer);
    };
  }, [container, item, pageKey]);
}
