import { unitHeight, withProbe } from "@/lib/viewport-probe";

/**
 * The phone's frame takes its height from what the screen measures, not from a style iOS was given when the app was
 * added (private-repo/1p/plans/mobile-shell/, section 01, "one place reads the screen's size").
 *
 * iOS reads `apple-mobile-web-app-status-bar-style` once, when the app is added to the Home Screen, so two kinds of
 * installed copy are about. One added under `black-translucent` (served until 2026-11-15) draws the page from the
 * screen's top under the clock; one added under `default` starts the page below the clock's band, which iOS draws.
 * Under the first, the viewport's own measures can read short of the screen by the clock's room (`100dvh`, and after
 * the keyboard `innerHeight` too: 873 on a 932 tall screen), and a frame of `100dvh` stopped there with a band under
 * the bottom bar (Frank, 2026-11-16; a reinstall cleared it). So in an iPhone's Home Screen app the frame reads the
 * screen itself, with `100dvh` in `mobile/phone-shell.css` the fallback until it has, and everywhere else.
 */

/** What the frame's height is decided from, read in one pass (readFrameFacts). */
export interface FrameFacts {
  /** A Home Screen app on an iPhone or iPad: `navigator.standalone`, which only iOS sets. */
  iosApp: boolean;
  innerWidth: number;
  innerHeight: number;
  /** `100dvh` in pixels, or null where the browser does not know the unit. */
  dvh: number | null;
  /** The clock's room the page keeps at its top: the top safe-area token (the phone's inset, or the status-bar floor). */
  topRoom: number;
  screenWidth: number;
  screenHeight: number;
}

/** The frame's height in pixels, and what it came from; null keeps the stylesheet's `100dvh`. */
export type FrameHeight = { px: number; from: "screen" | "viewport" } | null;

/** Within a pixel: what the phone reports comes in fractions. */
const SLACK_PX = 1;

/**
 * Whether the page is drawn from the screen's top, under the clock: an iPhone app added under the old
 * `black-translucent` style. Held upright, with the window the screen's width (held sideways an iPhone shows no clock,
 * and an iPad's Split View or Slide Over is a window, not the screen), and either the page keeps room for the clock or
 * it is as tall as the screen. A copy added under `default` starts below the clock's band: no room, and shorter than
 * the screen. A copy that WebKit bug 301994 hits reads like that too, and is drawn like it (the band above the page is
 * iOS's), so it is handled as one.
 */
export function pageUnderTheClock(facts: FrameFacts): boolean {
  if (!facts.iosApp) return false;
  if (facts.innerHeight <= facts.innerWidth) return false;
  const across = Math.min(facts.screenWidth, facts.screenHeight);
  const tall = Math.max(facts.screenWidth, facts.screenHeight);
  if (Math.abs(facts.innerWidth - across) > SLACK_PX) return false;
  return facts.topRoom > 0 || facts.innerHeight >= tall - SLACK_PX;
}

/**
 * The frame's height. Outside an iPhone's Home Screen app, none: `100dvh` is the visible area in a tab as the
 * browser's bars come and go, and right in an Android app. Under the clock, the screen's height: the page runs from
 * the screen's top to its foot whatever the viewport reads. Below the clock's band, the larger of the two viewport
 * measures, since either one has been seen to read short and neither long (`lvh` and `vh` have, WebKit bug 316008,
 * so they are not read).
 */
export function phoneFrameHeight(facts: FrameFacts): FrameHeight {
  if (!facts.iosApp) return null;
  if (pageUnderTheClock(facts)) return { px: Math.max(facts.screenWidth, facts.screenHeight), from: "screen" };
  const measured = Math.max(facts.innerHeight, facts.dvh ?? 0);
  return measured > 0 ? { px: measured, from: "viewport" } : null;
}

/** Reads the facts: the window, the screen, `100dvh` and the top safe-area token, through hidden probes. */
export function readFrameFacts(win: Window = window, doc: Document = win.document): FrameFacts {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  return {
    iosApp: nav.standalone === true,
    innerWidth: win.innerWidth,
    innerHeight: win.innerHeight,
    dvh: unitHeight(doc, "dvh"),
    topRoom: withProbe(doc, { "padding-top": "var(--safe-top)" }, (probe) => Number.parseFloat(win.getComputedStyle(probe).paddingTop) || 0),
    screenWidth: win.screen.width,
    screenHeight: win.screen.height,
  };
}

/** Where the measured height lands: the frame's one height source (`mobile/phone-shell.css`), on `<html>`. */
export const FRAME_HEIGHT_PROPERTY = "--phone-frame-height";
/** What the height came from, on `<html>`, for a test or the Viewport card to read. */
export const FRAME_HEIGHT_FROM_ATTRIBUTE = "data-phone-frame-height";

/** How long after a turn, a resize or the keyboard going the viewport has settled, before it is read again. */
const SETTLE_MS = 350;

/**
 * Sizes the frame from the screen before the first render, in an iPhone's Home Screen app only, and again whenever the
 * screen may have changed: a resize, a turn, the keyboard going (the visual viewport's resize, a field's blur) and the
 * app coming back to the front. Returns the cleanup.
 */
export function markPhoneFrameHeight(doc: Document = document, win: Window = window): () => void {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  if (nav.standalone !== true) return () => {};
  const html = doc.documentElement;
  const apply = () => {
    const height = phoneFrameHeight(readFrameFacts(win, doc));
    if (height) {
      html.style.setProperty(FRAME_HEIGHT_PROPERTY, `${height.px}px`);
      html.setAttribute(FRAME_HEIGHT_FROM_ATTRIBUTE, height.from);
    } else {
      html.style.removeProperty(FRAME_HEIGHT_PROPERTY);
      html.removeAttribute(FRAME_HEIGHT_FROM_ATTRIBUTE);
    }
  };
  let frame = 0;
  const later = () => {
    if (frame) return;
    frame = win.requestAnimationFrame(() => {
      frame = 0;
      apply();
    });
  };
  // iOS can report a turn's or the keyboard's sizes late, so each is read at once and again once it has settled; the
  // visual viewport's resizes during the keyboard's slide are read only then.
  let settle: ReturnType<typeof setTimeout> | undefined;
  const settled = () => {
    clearTimeout(settle);
    settle = setTimeout(later, SETTLE_MS);
  };
  const nowAndSettled = () => {
    later();
    settled();
  };
  const onVisible = () => {
    if (doc.visibilityState === "visible") later();
  };
  if (doc.body) apply();
  else doc.addEventListener("DOMContentLoaded", apply, { once: true });
  win.addEventListener("resize", nowAndSettled);
  win.addEventListener("orientationchange", nowAndSettled);
  win.addEventListener("pageshow", later);
  win.visualViewport?.addEventListener("resize", settled);
  doc.addEventListener("focusout", settled);
  doc.addEventListener("visibilitychange", onVisible);
  return () => {
    if (frame) win.cancelAnimationFrame(frame);
    clearTimeout(settle);
    doc.removeEventListener("DOMContentLoaded", apply);
    win.removeEventListener("resize", nowAndSettled);
    win.removeEventListener("orientationchange", nowAndSettled);
    win.removeEventListener("pageshow", later);
    win.visualViewport?.removeEventListener("resize", settled);
    doc.removeEventListener("focusout", settled);
    doc.removeEventListener("visibilitychange", onVisible);
  };
}
