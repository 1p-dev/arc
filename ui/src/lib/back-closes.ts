/**
 * The phone's own Back closes what is open over a page before it leaves the page (private-repo/1p/plans/mobile-shell/,
 * section 04, "Back"): a sheet, the person's panel, the Menu. Android's Back gesture and a browser's Back walk the
 * history, so while anything is open one same-URL history entry stands for it, and a Back that pops that entry closes
 * the topmost thing open instead of leaving the page. The entry spreads the router's own state (`key`, `idx`, `usr`),
 * so react-router sees the same location and nothing re-renders as a navigation.
 *
 * - **One entry for every open layer.** A Back closes the top layer, and a new entry is pushed while others stay open,
 *   so the next Back closes the next one.
 * - **Closed another way** (a choice, a press outside, Escape), the last layer gives its entry back with one
 *   `history.back()`, deferred a moment so a picker that replaces its menu in the same tick keeps the entry.
 *   A route that rewrites its entry at the same URL while a layer is open drops the entry's mark, so the entry is
 *   still recognised by the unchanged URL and history length; a `replace` navigation to a different URL (such as
 *   picking a tab from an overflow drawer) keeps its replaced entry instead of stepping back over it.
 * - **Closed by a navigation** (a row in the Menu), the new page's entry is on top of the layer's and cannot be taken
 *   back, so the layer's is left behind. A later Back that lands on it, with nothing open, steps over it, so a page
 *   reached through the Menu is not in the history twice. A phone has no Forward gesture, so a landing is taken as a
 *   Back.
 * - **A Back with nothing open** (a layer closed, then the page's own `navigate(-1)` before the entry was given back)
 *   was meant for the page, so it goes on one more step past the layer's entry.
 */

export const BACK_LAYER_STATE_KEY = "p1BackLayer";

export interface BackLayers {
  /** Records an open layer; returns the function to call once it has closed by any means other than Back. */
  open(close: () => void): () => void;
}

type StateRecord = Record<string, unknown>;

export function createBackLayers(win: Window, defer: (run: () => void) => void = (run) => void win.setTimeout(run, 0)): BackLayers {
  const stack: Array<() => void> = [];
  // Whether the entry on top of the history is the one standing for the open layers, and the history's length and URL
  // once it was pushed.
  let owned = false;
  let lengthWhenPushed = 0;
  let urlWhenPushed = "";

  const stateOf = (): StateRecord => (win.history.state ?? {}) as StateRecord;
  const urlOf = (): string => win.location?.href ?? "";
  const onOurEntry = () => stateOf()[BACK_LAYER_STATE_KEY] === true;
  const push = () => {
    win.history.pushState({ ...stateOf(), [BACK_LAYER_STATE_KEY]: true }, "");
    owned = true;
    lengthWhenPushed = win.history.length;
    urlWhenPushed = urlOf();
  };

  win.addEventListener("popstate", () => {
    if (owned) {
      if (onOurEntry()) return;
      owned = false;
      const close = stack.pop();
      if (!close) {
        win.history.back();
        return;
      }
      if (stack.length > 0) push();
      close();
      return;
    }
    // An entry a layer left behind when a navigation closed it.
    if (onOurEntry() && stack.length === 0) win.history.back();
  });

  return {
    open(close) {
      const layer = () => close();
      stack.push(layer);
      if (!owned) push();
      return () => {
        const at = stack.indexOf(layer);
        // A Back closed it, and took its entry with it.
        if (at < 0) return;
        stack.splice(at, 1);
        defer(() => {
          if (stack.length > 0 || !owned) return;
          owned = false;
          if (urlOf() !== urlWhenPushed) return;
          if (onOurEntry() || win.history.length === lengthWhenPushed) win.history.back();
        });
      };
    },
  };
}

let shared: BackLayers | null = null;

/** The window's one set of layers, made on first use. */
export function backLayers(): BackLayers {
  shared ??= createBackLayers(window);
  return shared;
}
