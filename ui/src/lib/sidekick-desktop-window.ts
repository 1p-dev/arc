/**
 * Page-side half of Sidekick's desktop window contract.
 *
 * Everything here activates only when the document opened with
 * `?presentation=desktop` (latched by PresentationProvider). In a plain
 * browser or the browser extension side panel nothing runs, no attributes are
 * written, and no host bridge messages are posted.
 */

export type SidekickWindowOs = "windows" | "macos";
export type SidekickTheme = "light" | "dark";

export interface SidekickRegionRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SidekickRegionsMessage {
  sidekick: "regions";
  v: 2;
  drag: SidekickRegionRect[];
  noDrag: SidekickRegionRect[];
}

export interface SidekickWindowsThemeMessage {
  sidekick: "theme";
  v: 2;
  theme: SidekickTheme;
}

export interface SidekickMacChromeMessage {
  sidekick: "chrome";
  v: 1;
  titlebar: boolean;
  theme: SidekickTheme;
}

export interface SidekickWindowState {
  active: boolean;
  os: SidekickWindowOs | null;
  fullscreen: boolean;
  captionLeftPx: number;
  captionRightPx: number;
  titlebarHeightPx: number;
}

export interface SidekickHostWindow extends Window {
  __sidekickRegionsOwned?: boolean;
  chrome?: {
    webview?: {
      postMessage?: (message: unknown) => void;
    };
  };
  webkit?: {
    messageHandlers?: {
      sidekickRegions?: { postMessage?: (message: unknown) => void };
      sidekickChrome?: { postMessage?: (message: unknown) => void };
    };
  };
}

export const SIDEKICK_TITLEBAR_ATTR = "data-sidekick-titlebar";
export const SIDEKICK_THEME_ATTR = "data-sidekick-theme";
export const SIDEKICK_WINDOW_ATTR = "data-sidekick-window";
export const SIDEKICK_FULLSCREEN_ATTR = "data-sidekick-fullscreen";
export const SIDEKICK_TIGHT_ATTR = "data-sidekick-tight";
export const SIDEKICK_PEEKING_ATTR = "data-sidekick-peeking";
export const SIDEKICK_DRAG_ATTR = "data-sidekick-drag";
export const SIDEKICK_NO_DRAG_ATTR = "data-sidekick-no-drag";
export const SIDEKICK_WINDOW_STATE_EVENT = "sidekick:windowstate";

export const SIDEKICK_TITLEBAR_HEIGHT_FALLBACK_PX = 48;
export const SIDEKICK_MAC_CAPTION_LEFT_FALLBACK_PX = 84;
export const SIDEKICK_WINDOWS_CAPTION_RIGHT_FALLBACK_PX = 144;
export const SIDEKICK_WINDOWS_CORNER_GAP_PX = 8;
export const SIDEKICK_REGION_MAX_RECTS = 256;

const AUTO_NO_DRAG_ATTR = "data-sidekick-auto-no-drag";
const POPOVER_SELECTOR = '[data-radix-popper-content-wrapper], [role="menu"], [role="dialog"], [role="listbox"]';
const INTERACTIVE_SELECTOR =
  'button, a[href], input, select, textarea, summary, [role="button"], [role="tab"], [role="menuitem"], [role="combobox"], [role="link"], [tabindex]:not([tabindex="-1"])';

export function parseCssPx(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const value = Number.parseFloat(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return value;
}

function readRootCssPx(doc: Document, name: string): number | null {
  const root = doc.documentElement;
  const inline = parseCssPx(root.style.getPropertyValue(name));
  if (inline !== null) return inline;
  const view = doc.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return null;
  return parseCssPx(view.getComputedStyle(root).getPropertyValue(name));
}

export function readSidekickWindowState(doc: Document = document): SidekickWindowState {
  const root = doc.documentElement;
  const active = root.getAttribute(SIDEKICK_TITLEBAR_ATTR) === "1";
  const rawOs = root.getAttribute(SIDEKICK_WINDOW_ATTR);
  const os: SidekickWindowOs | null = rawOs === "windows" || rawOs === "macos" ? rawOs : null;
  const fullscreen = root.getAttribute(SIDEKICK_FULLSCREEN_ATTR) === "1";
  const rawHeight = readRootCssPx(doc, "--sidekick-titlebar-h");
  const titlebarHeightPx =
    rawHeight !== null && rawHeight > 0 ? rawHeight : SIDEKICK_TITLEBAR_HEIGHT_FALLBACK_PX;
  const captionLeftPx =
    !active || os !== "macos" || fullscreen
      ? 0
      : (readRootCssPx(doc, "--sidekick-caption-left") ?? SIDEKICK_MAC_CAPTION_LEFT_FALLBACK_PX);
  const captionRightPx =
    !active || os !== "windows" || fullscreen
      ? 0
      : (readRootCssPx(doc, "--sidekick-caption-right") ?? SIDEKICK_WINDOWS_CAPTION_RIGHT_FALLBACK_PX);
  return { active, os, fullscreen, captionLeftPx, captionRightPx, titlebarHeightPx };
}

export function readSidekickCaptionRightPx(doc: Document = document): number {
  return readSidekickWindowState(doc).captionRightPx;
}

export function shellCornerRightInsetPx(defaultInsetPx: number, doc: Document = document): number {
  const captionRight = readSidekickCaptionRightPx(doc);
  return captionRight > 0 ? Math.max(defaultInsetPx, captionRight + SIDEKICK_WINDOWS_CORNER_GAP_PX) : defaultInsetPx;
}

export function isInMacCaptionCorner(doc: Document, x: number, y: number): boolean {
  const state = readSidekickWindowState(doc);
  if (!state.active || state.os !== "macos" || state.fullscreen || state.captionLeftPx <= 0) return false;
  return x > 0 && y > 0 && x <= state.captionLeftPx && y <= state.titlebarHeightPx;
}

export function readResolvedTheme(doc: Document = document): SidekickTheme {
  return doc.documentElement.classList.contains("dark") ? "dark" : "light";
}

export function clipRectToBand(
  rect: { left: number; top: number; right: number; bottom: number },
  viewportW: number,
  bandH: number,
): SidekickRegionRect | null {
  if (viewportW <= 0 || bandH <= 0) return null;
  const left = Math.max(0, Math.min(viewportW, rect.left));
  const right = Math.max(0, Math.min(viewportW, rect.right));
  const top = Math.max(0, Math.min(bandH, rect.top));
  const bottom = Math.max(0, Math.min(bandH, rect.bottom));
  const x = Math.floor(left);
  const y = Math.floor(top);
  const maxRight = Math.ceil(viewportW);
  const maxBottom = Math.ceil(bandH);
  const w = Math.min(maxRight, Math.ceil(right)) - x;
  const h = Math.min(maxBottom, Math.ceil(bottom)) - y;
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

export function pruneContainedRects(rects: readonly SidekickRegionRect[]): SidekickRegionRect[] {
  const unique: SidekickRegionRect[] = [];
  for (const rect of rects) {
    if (unique.some((other) => other.x === rect.x && other.y === rect.y && other.w === rect.w && other.h === rect.h)) {
      continue;
    }
    unique.push(rect);
  }
  const kept: SidekickRegionRect[] = [];
  for (let i = 0; i < unique.length; i += 1) {
    const a = unique[i];
    const contained = unique.some((b, j) => {
      if (i === j) return false;
      return b.x <= a.x && b.y <= a.y && b.x + b.w >= a.x + a.w && b.y + b.h >= a.y + a.h;
    });
    if (!contained) kept.push(a);
    if (kept.length >= SIDEKICK_REGION_MAX_RECTS) break;
  }
  return kept;
}

function isHiddenOrInert(el: Element, win: Window, allowOwnAriaHidden: boolean): boolean {
  if (el.closest("[inert], [hidden]")) return true;
  if (allowOwnAriaHidden) {
    if (el.parentElement?.closest('[aria-hidden="true"]')) return true;
  } else if (el.closest('[aria-hidden="true"]')) {
    return true;
  }
  if (typeof win.getComputedStyle === "function") {
    const style = win.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return true;
  }
  return false;
}

/**
 * Mark open popovers, menus and dialogs overlapping the top title-bar band with
 * `data-sidekick-no-drag`, and clear our marker once they close or move clear.
 */
export function syncOpenPopoverNoDragMarkers(doc: Document, win: Window, bandH: number): void {
  const viewportW = win.innerWidth || doc.documentElement.clientWidth || 0;
  const activeSet = new Set<Element>();
  for (const el of doc.querySelectorAll(POPOVER_SELECTOR)) {
    if (isHiddenOrInert(el, win, false)) continue;
    const clipped = clipRectToBand(el.getBoundingClientRect(), viewportW, bandH);
    if (!clipped) continue;
    activeSet.add(el);
    if (!el.hasAttribute(SIDEKICK_NO_DRAG_ATTR)) {
      el.setAttribute(SIDEKICK_NO_DRAG_ATTR, "1");
      el.setAttribute(AUTO_NO_DRAG_ATTR, "1");
    }
  }
  for (const el of doc.querySelectorAll(`[${AUTO_NO_DRAG_ATTR}]`)) {
    if (!activeSet.has(el)) {
      el.removeAttribute(SIDEKICK_NO_DRAG_ATTR);
      el.removeAttribute(AUTO_NO_DRAG_ATTR);
    }
  }
}

export function collectSidekickRegions(doc: Document = document, win: Window = window): SidekickRegionsMessage {
  const state = readSidekickWindowState(doc);
  const bandH = state.titlebarHeightPx;
  const viewportW = win.innerWidth || doc.documentElement.clientWidth || 0;
  syncOpenPopoverNoDragMarkers(doc, win, bandH);

  const rawDrag: SidekickRegionRect[] = [];
  for (const el of doc.querySelectorAll(`[${SIDEKICK_DRAG_ATTR}]`)) {
    if (isHiddenOrInert(el, win, true)) continue;
    const clipped = clipRectToBand(el.getBoundingClientRect(), viewportW, bandH);
    if (clipped) rawDrag.push(clipped);
  }

  const rawNoDrag: SidekickRegionRect[] = [];
  const noDragSeen = new Set<Element>();
  for (const el of doc.querySelectorAll(`[${SIDEKICK_NO_DRAG_ATTR}], ${INTERACTIVE_SELECTOR}, ${POPOVER_SELECTOR}`)) {
    if (noDragSeen.has(el)) continue;
    noDragSeen.add(el);
    if (isHiddenOrInert(el, win, false)) continue;
    const clipped = clipRectToBand(el.getBoundingClientRect(), viewportW, bandH);
    if (clipped) rawNoDrag.push(clipped);
  }

  return {
    sidekick: "regions",
    v: 2,
    drag: pruneContainedRects(rawDrag),
    noDrag: pruneContainedRects(rawNoDrag),
  };
}

export function postSidekickRegions(win: SidekickHostWindow, message: SidekickRegionsMessage): void {
  try {
    win.chrome?.webview?.postMessage?.(message);
  } catch {
    // Host bridge unavailable or detached.
  }
  try {
    win.webkit?.messageHandlers?.sidekickRegions?.postMessage?.(message);
  } catch {
    // Host bridge unavailable or detached.
  }
}

export function postSidekickTheme(win: SidekickHostWindow, theme: SidekickTheme): void {
  const windowsMessage: SidekickWindowsThemeMessage = { sidekick: "theme", v: 2, theme };
  const macMessage: SidekickMacChromeMessage = { sidekick: "chrome", v: 1, titlebar: true, theme };
  try {
    win.chrome?.webview?.postMessage?.(windowsMessage);
  } catch {
    // Host bridge unavailable or detached.
  }
  try {
    win.webkit?.messageHandlers?.sidekickChrome?.postMessage?.(macMessage);
  } catch {
    // Host bridge unavailable or detached.
  }
}
