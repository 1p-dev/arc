/**
 * Where focus goes when a row's actions menu closes (RowActionsMenu).
 *
 * The menus stop Radix from putting focus back on their own: an action that
 * opens an inline editor (Rename) mounts an input that takes focus, and Radix
 * restoring the trigger a moment later would blur that input and commit it
 * empty. Stopping it for every action, though, left focus on the page's body
 * after Pin, Hide or Move, so a keyboard user started again from the top of
 * the page (WCAG 2.4.3). This puts it back by hand, and only when nothing else
 * has taken it:
 *
 * - something the action opened holds focus (the editor, a dialog, a sheet):
 *   it keeps it. A dialog or a sheet then gives focus back, as it closes, to
 *   whatever held it before it opened, which was an item of the menu and is
 *   gone, so focus fell to the body after Delete's confirmation or a picker
 *   sheet. The snapshot is kept until the dialog or sheet has closed and its
 *   own return has had its turn, and used then when focus found no home;
 * - otherwise focus goes back to where it was when the menu opened, when that
 *   was in the row; else to the trigger (the row's dots); else to the row's
 *   first control (a busy row swaps its dots for a spinner);
 * - and when the row has moved or gone (Pin moves it to Pinned, Hide and Move
 *   take it out of the list), to its nearest surviving neighbour: the next
 *   control after it in the same list, else the one before it.
 *
 * The row and its neighbours are noted as the menu opens, while the row is
 * still there. An action that finishes later (Hide waits for the server)
 * removes the row after focus came back to it, so for a while afterwards a
 * row that goes away with focus on it hands focus on to the next survivor,
 * until focus moves anywhere else.
 */

const TABBABLE = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(", ");

/** The list a row belongs to, so a neighbour is never looked for on the far side of the page. */
const ROW_SCOPE = "ul, ol, table, [role='list'], [role='grid'], [role='tree'], [role='listbox'], nav, aside, main, [role='dialog']";

/** Neighbours remembered on each side. */
const NEIGHBOURS = 8;

/** How long a row that goes away with focus on it still hands focus on. */
export const MENU_FOCUS_WATCH_MS = 15_000;

/** What an action can open over the page and hand focus back from: a dialog, a confirmation, a sheet. */
const LAYER = "[role='dialog'], [role='alertdialog']";

/**
 * How long, after that layer closed, the page may still be hidden from the
 * tree (a modal lifts its `aria-hidden` in a later effect) before the return
 * gives up.
 */
const LAYER_SETTLE_MS = 1_000;

export interface MenuFocusSnapshot {
  /** In order of preference: where focus was, the trigger, the row's controls, then the neighbours after and before. */
  candidates: HTMLElement[];
}

function reachable(el: HTMLElement): boolean {
  return el.isConnected && !el.closest("[inert], [hidden], [aria-hidden='true']");
}

function tabbablesIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(TABBABLE)];
}

/**
 * Notes, as a menu opens, where focus can go back to when it closes.
 * `trigger` is the menu's trigger; `row` the row around it, when the menu
 * knows it (a dots menu inside a row's right-click menu).
 */
export function captureMenuFocus(trigger: HTMLElement | null, row: HTMLElement | null = null): MenuFocusSnapshot | null {
  if (!trigger || !trigger.isConnected) return null;
  const doc = trigger.ownerDocument;
  const unit = row && row.contains(trigger) ? row : trigger;
  const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  const own = [
    active && unit.contains(active) ? active : null,
    trigger,
    ...tabbablesIn(trigger),
    ...(unit === trigger ? [] : tabbablesIn(unit)),
  ].filter((el): el is HTMLElement => el !== null);

  const scope = unit.parentElement?.closest<HTMLElement>(ROW_SCOPE) ?? doc.body;
  const after: HTMLElement[] = [];
  const before: HTMLElement[] = [];
  // Whether a neighbour can take focus is asked when the menu closes: a
  // modal menu hides the rest of the page from the tree while it is open.
  for (const el of tabbablesIn(scope)) {
    if (unit.contains(el) || el.contains(unit) || el.closest("[inert], [hidden]")) continue;
    if (unit.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) {
      after.push(el);
      if (after.length === NEIGHBOURS) break;
    } else {
      before.push(el);
      if (before.length > NEIGHBOURS) before.shift();
    }
  }
  return { candidates: [...new Set([...own, ...after, ...before.reverse()])] };
}

/** Focuses the first candidate that is still on the page and takes focus. */
function focusFirst(candidates: HTMLElement[]): HTMLElement | null {
  for (const el of candidates) {
    if (!reachable(el)) continue;
    el.focus();
    if (el.ownerDocument.activeElement === el) return el;
  }
  return null;
}

let stopWatching: (() => void) | null = null;

/**
 * Hands focus on when the element it came back to leaves the page with focus
 * on it, until focus moves anywhere else or `MENU_FOCUS_WATCH_MS` passes.
 */
function watch(focused: HTMLElement, candidates: HTMLElement[]) {
  stopWatching?.();
  const doc = focused.ownerDocument;
  let current = focused;
  let handing = false;
  const observer = new MutationObserver(() => {
    if (current.isConnected) return;
    const active = doc.activeElement;
    if (active && active !== doc.body) return stop();
    handing = true;
    const next = focusFirst(candidates);
    handing = false;
    if (next) current = next;
    else stop();
  });
  const onFocusIn = (event: FocusEvent) => {
    if (!handing && event.target !== current) stop();
  };
  const onFocusOut = () => {
    // Leaving the page takes focus away without a removal: the person moved on.
    queueMicrotask(() => {
      if (current.isConnected && doc.activeElement !== current) stop();
    });
  };
  const timer = window.setTimeout(() => stop(), MENU_FOCUS_WATCH_MS);
  function stop() {
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    window.clearTimeout(timer);
    if (stopWatching === stop) stopWatching = null;
  }
  observer.observe(doc.body, { childList: true, subtree: true });
  doc.addEventListener("focusin", onFocusIn, true);
  doc.addEventListener("focusout", onFocusOut, true);
  stopWatching = stop;
}

/**
 * Waits for a dialog or sheet the action opened to close, then puts focus
 * back from the snapshot when the layer's own return found nothing (it
 * returns to the menu item that opened it, which went with the menu). Stops
 * as soon as focus lands anywhere outside the layer: its own return worked,
 * or someone else placed it.
 */
function awaitLayer(layer: HTMLElement, candidates: HTMLElement[]) {
  stopWatching?.();
  const doc = layer.ownerDocument;
  let attemptTimer: number | undefined;
  let giveUpTimer: number | undefined;
  const attempt = () => {
    attemptTimer = undefined;
    const active = doc.activeElement;
    if (active && active !== doc.body) return stop();
    const focused = focusFirst(candidates);
    if (focused) {
      stop();
      watch(focused, candidates);
    } else if (!candidates.some((el) => el.isConnected)) {
      stop();
    }
    // Otherwise the page is still hidden behind the closing layer: the next
    // change (its aria-hidden or inert lifting) tries again.
  };
  const observer = new MutationObserver(() => {
    if (layer.isConnected) return;
    giveUpTimer ??= window.setTimeout(() => stop(), LAYER_SETTLE_MS);
    // A tick later, so the layer's own return runs first (Radix's runs a tick after it unmounts).
    attemptTimer ??= window.setTimeout(attempt, 0);
  });
  const onFocusIn = (event: FocusEvent) => {
    if (event.target instanceof Node && !layer.contains(event.target)) stop();
  };
  function stop() {
    observer.disconnect();
    doc.removeEventListener("focusin", onFocusIn, true);
    window.clearTimeout(attemptTimer);
    window.clearTimeout(giveUpTimer);
    if (stopWatching === stop) stopWatching = null;
  }
  observer.observe(doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-hidden", "inert", "hidden"] });
  doc.addEventListener("focusin", onFocusIn, true);
  stopWatching = stop;
}

/** The layer an action opened, when it is not the one the row itself lives in. */
function openedLayer(el: Element | null, candidates: HTMLElement[]): HTMLElement | null {
  const layer = el?.closest<HTMLElement>(LAYER) ?? null;
  return layer && !candidates.some((candidate) => layer.contains(candidate)) ? layer : null;
}

/** The last layer open on the page (the topmost) that is not the row's own. */
function topLayer(doc: Document, candidates: HTMLElement[]): HTMLElement | null {
  const layers = [...doc.querySelectorAll<HTMLElement>(LAYER)].reverse();
  return layers.find((layer) => openedLayer(layer, candidates) !== null) ?? null;
}

/**
 * Puts focus back after a menu closed, unless something else already holds
 * it. Returns what took focus, or null when focus was left alone or nothing
 * could take it yet.
 */
export function restoreMenuFocus(snapshot: MenuFocusSnapshot | null, doc: Document = document): HTMLElement | null {
  if (!snapshot) return null;
  const { candidates } = snapshot;
  const active = doc.activeElement;
  if (active && active !== doc.body && active.isConnected) {
    // The action opened something that took focus (an editor, a dialog, a
    // sheet): leave it there. A dialog or sheet gives it back here as it closes.
    const layer = openedLayer(active, candidates);
    if (layer) awaitLayer(layer, candidates);
    return null;
  }
  const focused = focusFirst(candidates);
  if (focused) {
    watch(focused, candidates);
    return focused;
  }
  // A sheet that takes no focus as it opens (vaul's) still hides the page
  // from the tree, so nothing here could take focus: wait for it to close.
  const layer = topLayer(doc, candidates);
  if (layer) awaitLayer(layer, candidates);
  return null;
}
