/**
 * Floating overlay scrollbar for sandboxed HTML file previews (`HtmlPreview` in FileViewer.tsx) and for Arc's own Live
 * arc app (`runtime/assets/apps/arc-live/`), which loads it by its own script tag and styles it in its `pulse.css`.
 *
 * It draws the bar of the page itself, and of each box the page marks with `data-arc-overlay-scrollbar-box="x"` or
 * `"y"` (the way it scrolls). A marked box fills a positioned parent, which takes the box's track. Boxes are read once,
 * at the start, so a page that builds them in script loads this one after it. Any other box keeps the browser's bar,
 * which an HTML preview's injected style makes quiet when `data-arc-overlay-scrollbar-native` says that it takes room.
 * Marked boxes are for Live arc: an HTML preview's injected style draws the page's own bar only.
 *
 * Loaded as a classic external script from Arc's own origin (`script-src 'self'`) so the preview keeps
 * `sandbox="allow-scripts"` and Arc's strict CSP (no `'unsafe-inline'`) unchanged.
 *
 * Security & fail-open guarantees:
 * - Trusts nothing in the previewed page: leaks no globals, never calls `postMessage`, `fetch`, `eval`, or `innerHTML`,
 *   and never touches `window.parent` or `window.top`.
 * - Picks the thumb colour from the page's own rendered background (including oklch/oklab/lab/lch/display-p3 via a 1x1
 *   canvas, and falling back to computed body text colour for gradients, background images, or `color-scheme: dark`
 *   with no opaque background). Re-reads on `class`/`style` changes and whenever a thumb goes from hidden to shown.
 * - Leaves the native scrollbar visible unless setup succeeds completely, `html` does not break `position: fixed`, and
 *   no page-authored scrollbar styling exists. Any throw during setup tears down tracks/attributes and fails open.
 * - Coalesces observer/resize updates into one `requestAnimationFrame` with all layout reads before any writes, and
 *   only activates axes that are genuinely scrollable (`overflow-x: hidden` / `clip` never gets a sideways thumb).
 */
(() => {
  "use strict";

  const ACTIVE_ATTR = "data-arc-overlay-scrollbar";
  const SURFACE_ATTR = "data-arc-overlay-scrollbar-surface";
  const TRACK_ATTR = "data-arc-overlay-scrollbar-track";
  const THUMB_ATTR = "data-arc-overlay-scrollbar-thumb";
  const BOX_ATTR = "data-arc-overlay-scrollbar-box";
  const NATIVE_ATTR = "data-arc-overlay-scrollbar-native";
  const NATIVE_SIZE_VAR = "--arc-sb-native-size";
  const TRACK_INSET_PX = 4;
  const MIN_THUMB_PX = 24;
  const HIDE_DELAY_MS = 2000;

  let colorCtx = null;
  let colorCtxChecked = false;

  function getColorCanvasContext() {
    if (colorCtxChecked) {
      return colorCtx;
    }
    colorCtxChecked = true;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 1;
      canvas.height = 1;
      colorCtx = canvas.getContext("2d", { willReadFrequently: true });
    } catch {
      colorCtx = null;
    }
    return colorCtx;
  }

  function parseCssColor(value) {
    if (typeof value !== "string") {
      return null;
    }
    const raw = value.trim().toLowerCase();
    if (!raw || raw === "transparent") {
      return { r: 0, g: 0, b: 0, a: 0 };
    }
    const rgb = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(raw);
    if (rgb) {
      const r = Number.parseFloat(rgb[1]);
      const g = Number.parseFloat(rgb[2]);
      const b = Number.parseFloat(rgb[3]);
      let a = 1;
      if (rgb[4] !== undefined) {
        a = rgb[4].endsWith("%") ? Number.parseFloat(rgb[4]) / 100 : Number.parseFloat(rgb[4]);
      }
      if ([r, g, b, a].every((n) => Number.isFinite(n))) {
        return {
          r: Math.min(255, Math.max(0, r)),
          g: Math.min(255, Math.max(0, g)),
          b: Math.min(255, Math.max(0, b)),
          a: Math.min(1, Math.max(0, a)),
        };
      }
    }
    // Modern CSS colour spaces (`color(srgb ...)`, `oklch`, `oklab`, `lab`, `lch`, `color(display-p3 ...)`): 1x1 canvas.
    const ctx = getColorCanvasContext();
    if (!ctx) {
      return null;
    }
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return { r: data[0], g: data[1], b: data[2], a: data[3] / 255 };
    } catch {
      return null;
    }
  }

  function luminanceOf(color) {
    return 0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b;
  }

  function compositeOver(top, bottom) {
    const a = top.a;
    return {
      r: top.r * a + bottom.r * (1 - a),
      g: top.g * a + bottom.g * (1 - a),
      b: top.b * a + bottom.b * (1 - a),
      a: 1,
    };
  }

  function hasBackgroundImage(style) {
    if (!style) {
      return false;
    }
    const img = (style.backgroundImage || "").trim().toLowerCase();
    return Boolean(img && img !== "none");
  }

  function toneFromTextColor(htmlStyle, bodyStyle) {
    const textColor = parseCssColor((bodyStyle && bodyStyle.color) || (htmlStyle && htmlStyle.color) || "");
    if (textColor && textColor.a > 0) {
      // Light text implies a dark surface; dark text implies a light surface.
      return luminanceOf(textColor) >= 128 ? "dark" : "light";
    }
    return "light";
  }

  function toneFromFullPageWrapper() {
    if (typeof document.elementsFromPoint !== "function") {
      return null;
    }
    try {
      const vw = window.innerWidth || document.documentElement.clientWidth || 0;
      const vh = window.innerHeight || document.documentElement.clientHeight || 0;
      if (vw < 32 || vh < 32) {
        return null;
      }
      const x = Math.max(0, vw - 16);
      const y = Math.max(0, Math.min(vh - 16, Math.round(vh / 2)));
      const hitList = document.elementsFromPoint(x, y);
      for (let i = 0; i < hitList.length; i += 1) {
        const el = hitList[i];
        if (!el || el === document.documentElement || el === document.body) {
          continue;
        }
        if (el.hasAttribute(TRACK_ATTR) || el.hasAttribute(THUMB_ATTR)) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < vw * 0.5 || rect.height < vh * 0.5) {
          continue;
        }
        const style = window.getComputedStyle(el);
        if (hasBackgroundImage(style)) {
          return toneFromTextColor(style, style);
        }
        const bg = parseCssColor(style.backgroundColor);
        if (bg && bg.a > 0) {
          const composited = compositeOver(bg, { r: 255, g: 255, b: 255, a: 1 });
          return luminanceOf(composited) < 128 ? "dark" : "light";
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * Reads the page's actual surface tone:
   * - When `html` or `body` paints a background image/gradient, judges from the body's computed text colour.
   * - When neither `html` nor `body` sets a non-transparent background colour, checks for a full-viewport wrapper
   *   under the right edge (e.g. `<div class="min-h-screen bg-slate-900">`), then falls back to body text colour
   *   (which also handles `color-scheme: dark` with no explicit background).
   * - Otherwise composites `body` over `html` over white (matching the white preview frame) and picks dark thumb on
   *   light pages (`luminance >= 128`) and light thumb on dark pages (`luminance < 128`).
   */
  function detectSurfaceTone() {
    try {
      if (typeof window.getComputedStyle !== "function") {
        return "light";
      }
      const htmlStyle = document.documentElement ? window.getComputedStyle(document.documentElement) : null;
      const bodyStyle = document.body ? window.getComputedStyle(document.body) : null;

      if (hasBackgroundImage(bodyStyle) || hasBackgroundImage(htmlStyle)) {
        return toneFromTextColor(htmlStyle, bodyStyle);
      }

      const htmlColor = htmlStyle ? parseCssColor(htmlStyle.backgroundColor) : null;
      const bodyColor = bodyStyle ? parseCssColor(bodyStyle.backgroundColor) : null;
      const hasOpaqueBg = Boolean((htmlColor && htmlColor.a > 0) || (bodyColor && bodyColor.a > 0));
      if (!hasOpaqueBg) {
        const wrapperTone = toneFromFullPageWrapper();
        if (wrapperTone) {
          return wrapperTone;
        }
        return toneFromTextColor(htmlStyle, bodyStyle);
      }

      let bg = { r: 255, g: 255, b: 255, a: 1 };
      if (htmlColor && htmlColor.a > 0) {
        bg = compositeOver(htmlColor, bg);
      }
      if (bodyColor && bodyColor.a > 0) {
        bg = compositeOver(bodyColor, bg);
      }
      return luminanceOf(bg) < 128 ? "dark" : "light";
    } catch {
      return "light";
    }
  }

  function syncSurfaceTone(root) {
    const next = detectSurfaceTone();
    if (root.getAttribute(SURFACE_ATTR) !== next) {
      root.setAttribute(SURFACE_ATTR, next);
    }
  }

  /**
   * CSS transforms, filters, perspective, paint/layout containment, or matching `will-change` on `<html>` turn the
   * root element into the containing block for `position: fixed` descendants, causing fixed tracks to scroll away with
   * the document. Decline activation in that case so the native scrollbar stays usable.
   */
  function htmlBreaksFixedPositioning(root) {
    if (!root || typeof window.getComputedStyle !== "function") {
      return false;
    }
    try {
      const style = window.getComputedStyle(root);
      const transform = (style.transform || "none").trim().toLowerCase();
      if (transform && transform !== "none") {
        return true;
      }
      for (const prop of ["translate", "rotate", "scale"]) {
        const val = (style.getPropertyValue(prop) || "none").trim().toLowerCase();
        if (val && val !== "none") {
          return true;
        }
      }
      const perspective = (style.perspective || "none").trim().toLowerCase();
      if (perspective && perspective !== "none") {
        return true;
      }
      const filter = (style.filter || "none").trim().toLowerCase();
      if (filter && filter !== "none") {
        return true;
      }
      const backdropFilter = (
        style.getPropertyValue("backdrop-filter") ||
        style.getPropertyValue("-webkit-backdrop-filter") ||
        "none"
      )
        .trim()
        .toLowerCase();
      if (backdropFilter && backdropFilter !== "none") {
        return true;
      }
      const contain = (style.getPropertyValue("contain") || "none").trim().toLowerCase();
      if (contain && /\b(?:paint|layout|strict|content)\b/.test(contain)) {
        return true;
      }
      const willChange = (style.willChange || "auto").trim().toLowerCase();
      if (willChange && /\b(?:transform|perspective|filter|backdrop-filter)\b/.test(willChange)) {
        return true;
      }
    } catch {
      return true;
    }
    return false;
  }

  function computedStylesScrollbar(el) {
    if (!el || typeof window.getComputedStyle !== "function") {
      return false;
    }
    try {
      const style = window.getComputedStyle(el);
      const width = style.getPropertyValue("scrollbar-width").trim().toLowerCase();
      if (width && width !== "auto") {
        return true;
      }
      const color = style.getPropertyValue("scrollbar-color").trim().toLowerCase();
      if (color && color !== "auto") {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  function hasCustomScrollbarStyling() {
    return computedStylesScrollbar(document.documentElement) || computedStylesScrollbar(document.body);
  }

  function isHiddenOrClip(overflowVal) {
    return overflowVal === "hidden" || overflowVal === "clip";
  }

  function isExplicitScroll(overflowVal) {
    return overflowVal === "auto" || overflowVal === "scroll" || overflowVal === "overlay";
  }

  /** One element's own scroll position and sizes along `axis`. Pure DOM read. */
  function readBox(el, axis) {
    const vertical = axis === "y";
    const scrollSize = vertical ? el.scrollHeight : el.scrollWidth;
    const clientSize = vertical ? el.clientHeight : el.clientWidth;
    return {
      scrollable: scrollSize > clientSize + 1,
      isViewport: false,
      isRtl: !vertical && window.getComputedStyle(el).direction === "rtl",
      el,
      scrollPos: vertical ? el.scrollTop : el.scrollLeft,
      scrollSize,
      clientSize,
    };
  }

  /**
   * Resolves the real scroll target for `axis`, respecting per-axis `overflow: hidden | clip` (including CSS viewport
   * propagation from `body` when `html` has both axes `visible`). Pure DOM read: makes no style writes.
   */
  function resolveScrollTarget(axis) {
    const root = document.documentElement;
    const docEl = document.scrollingElement || root;
    const body = document.body;
    const vertical = axis === "y";
    const prop = vertical ? "overflowY" : "overflowX";

    const htmlStyle = typeof window.getComputedStyle === "function" ? window.getComputedStyle(root) : null;
    const bodyStyle = body && typeof window.getComputedStyle === "function" ? window.getComputedStyle(body) : null;
    const htmlBothVisible = Boolean(
      htmlStyle && htmlStyle.overflowX === "visible" && htmlStyle.overflowY === "visible",
    );
    const viewportOverflow =
      (htmlBothVisible && bodyStyle ? bodyStyle[prop] : htmlStyle ? htmlStyle[prop] : "visible") || "visible";
    const viewportCanScroll = !isHiddenOrClip(viewportOverflow);

    const docScroll = vertical ? docEl.scrollHeight : docEl.scrollWidth;
    const docClient = vertical ? window.innerHeight || docEl.clientHeight : window.innerWidth || docEl.clientWidth;
    if (viewportCanScroll && docScroll > docClient + 1) {
      const isRtl = !vertical && Boolean(htmlStyle && htmlStyle.direction === "rtl");
      return {
        scrollable: true,
        isViewport: true,
        isRtl,
        el: docEl,
        scrollPos: vertical ? window.scrollY || docEl.scrollTop : window.scrollX || docEl.scrollLeft,
        scrollSize: docScroll,
        clientSize: docClient,
      };
    }

    if (body && body !== docEl && bodyStyle && isExplicitScroll(bodyStyle[prop])) {
      const m = readBox(body, axis);
      if (m.scrollable) {
        return m;
      }
    }

    return {
      scrollable: false,
      isViewport: true,
      isRtl: false,
      el: docEl,
      scrollPos: 0,
      scrollSize: docClient,
      clientSize: docClient,
    };
  }

  /** The bar along one axis: of the page, or of `box` when one is given, its track then beside it in its parent. */
  function createAxisController(root, axis, box) {
    const vertical = axis === "y";
    const track = document.createElement("div");
    track.setAttribute("aria-hidden", "true");
    track.setAttribute(TRACK_ATTR, axis);
    track.setAttribute("data-visible", "0");
    track.setAttribute("data-dragging", "0");
    track.style.display = "none";

    const thumb = document.createElement("div");
    thumb.setAttribute("aria-hidden", "true");
    thumb.setAttribute(THUMB_ATTR, "");
    track.appendChild(thumb);

    let thumbLen = 0;
    let hideTimer = 0;
    let drag = null;
    let lastScrollPos = null;

    function clearHideTimer() {
      if (hideTimer) {
        window.clearTimeout(hideTimer);
        hideTimer = 0;
      }
    }

    function scheduleHide() {
      clearHideTimer();
      hideTimer = window.setTimeout(() => {
        hideTimer = 0;
        if (!drag) {
          track.setAttribute("data-visible", "0");
        }
      }, HIDE_DELAY_MS);
    }

    function read() {
      return box ? readBox(box, axis) : resolveScrollTarget(axis);
    }

    function write(m) {
      lastScrollPos = m.scrollPos;
      if (!m.scrollable || m.scrollSize <= m.clientSize + 1) {
        thumbLen = 0;
        track.style.display = "none";
        track.setAttribute("data-visible", "0");
        return false;
      }
      const trackLen = Math.max(0, m.clientSize - TRACK_INSET_PX * 2);
      if (trackLen <= 0) {
        thumbLen = 0;
        track.style.display = "none";
        return false;
      }
      thumbLen = Math.min(trackLen, Math.max(MIN_THUMB_PX, (m.clientSize / m.scrollSize) * trackLen));
      const maxOffset = trackLen - thumbLen;
      const maxScroll = Math.max(1, m.scrollSize - m.clientSize);
      let ratio;
      if (m.isRtl) {
        // In RTL containers, scrollLeft runs from 0 (rightmost) down to -maxScroll (leftmost).
        ratio = Math.min(1, Math.max(0, (maxScroll + m.scrollPos) / maxScroll));
      } else {
        ratio = Math.min(1, Math.max(0, m.scrollPos / maxScroll));
      }
      const offset = ratio * maxOffset;
      track.style.display = "block";
      // `!important`, or the preview style's own reset (`inset:auto!important`) and a page's `!important` rules win.
      thumb.style.setProperty(vertical ? "top" : "left", `${offset}px`, "important");
      thumb.style.setProperty(vertical ? "height" : "width", `${thumbLen}px`, "important");
      return true;
    }

    function willReveal(m) {
      if (!m.scrollable || m.scrollSize <= m.clientSize + 1) {
        return false;
      }
      const moved = lastScrollPos !== null && m.scrollPos !== lastScrollPos;
      return moved && track.getAttribute("data-visible") !== "1";
    }

    function applyScroll(m) {
      const moved = lastScrollPos !== null && m.scrollPos !== lastScrollPos;
      if (!write(m) || !moved) {
        return false;
      }
      track.setAttribute("data-visible", "1");
      scheduleHide();
      return true;
    }

    function update() {
      return write(read());
    }

    track.addEventListener("pointerdown", (e) => {
      const m = read();
      if (!m.scrollable || m.scrollSize <= m.clientSize + 1 || thumbLen <= 0) {
        return;
      }
      e.preventDefault();
      try {
        track.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic or detached pointer: drag still tracks on the element.
      }
      drag = {
        startClient: vertical ? e.clientY : e.clientX,
        startScroll: m.scrollPos,
        isViewport: m.isViewport,
        isRtl: m.isRtl,
        el: m.el,
      };
      clearHideTimer();
      if (track.getAttribute("data-visible") !== "1") {
        syncSurfaceTone(root);
      }
      track.setAttribute("data-visible", "1");
      track.setAttribute("data-dragging", "1");
    });

    track.addEventListener("pointermove", (e) => {
      if (!drag || thumbLen <= 0) {
        return;
      }
      const m = read();
      const maxOffset = m.clientSize - TRACK_INSET_PX * 2 - thumbLen;
      if (maxOffset <= 0) {
        return;
      }
      const delta = (vertical ? e.clientY : e.clientX) - drag.startClient;
      const maxScroll = Math.max(0, m.scrollSize - m.clientSize);
      let nextScroll;
      if (drag.isRtl) {
        nextScroll = Math.min(0, Math.max(-maxScroll, drag.startScroll + (delta / maxOffset) * maxScroll));
      } else {
        nextScroll = Math.min(maxScroll, Math.max(0, drag.startScroll + (delta / maxOffset) * maxScroll));
      }
      if (vertical) {
        if (drag.isViewport) {
          window.scrollTo({ top: nextScroll, left: window.scrollX, behavior: "instant" });
        } else {
          drag.el.scrollTop = nextScroll;
        }
      } else if (drag.isViewport) {
        window.scrollTo({ left: nextScroll, top: window.scrollY, behavior: "instant" });
      } else {
        drag.el.scrollLeft = nextScroll;
      }
      update();
    });

    function endDrag(e) {
      if (!drag) {
        return;
      }
      drag = null;
      track.setAttribute("data-dragging", "0");
      try {
        track.releasePointerCapture(e.pointerId);
      } catch {
        // Pointer already released or cancelled.
      }
      scheduleHide();
    }

    track.addEventListener("pointerup", endDrag);
    track.addEventListener("pointercancel", endDrag);

    function destroy() {
      clearHideTimer();
      drag = null;
      if (track.parentNode) {
        track.parentNode.removeChild(track);
      }
    }

    (box ? box.parentElement : root).appendChild(track);
    return { read, write, update, willReveal, applyScroll, destroy };
  }

  /**
   * Tells the preview's style how much room the browser's own bar takes in a box, or nothing where bars float over the
   * content (macOS, phones). Read again on a resize: browser zoom changes it, and a hidden frame reads 0 until shown.
   */
  function syncNativeBarSize(root) {
    const probe = document.createElement("div");
    probe.style.cssText =
      "all:initial!important;position:fixed!important;visibility:hidden!important;overflow:scroll!important;width:99px!important;height:99px!important";
    root.appendChild(probe);
    const size = probe.offsetWidth - probe.clientWidth;
    probe.remove();
    if (size > 0) {
      root.style.setProperty(NATIVE_SIZE_VAR, `${size}px`);
      root.setAttribute(NATIVE_ATTR, "1");
    } else {
      root.style.removeProperty(NATIVE_SIZE_VAR);
      root.removeAttribute(NATIVE_ATTR);
    }
  }

  function init() {
    const root = document.documentElement;
    if (!root || root.getAttribute(ACTIVE_ATTR) === "1") {
      return;
    }
    if (hasCustomScrollbarStyling() || htmlBreaksFixedPositioning(root)) {
      return;
    }

    const boxes = Array.from(document.querySelectorAll(`body [${BOX_ATTR}="x"], body [${BOX_ATTR}="y"]`));
    // The page's two bars, then one for each marked box.
    const bars = [];
    let ro = null;
    let mo = null;
    let attrObserver = null;
    let rafId = 0;
    let tornDown = false;
    // What the next frame's pass covers: the bars whose content scrolled, or every bar.
    const scrolled = new Set();
    let updateAll = false;
    // Takes every listener off at once when the script stops.
    const listeners = new AbortController();

    function teardown() {
      if (tornDown) {
        return;
      }
      tornDown = true;
      // The browser's own bars come back first, whatever happens to the rest.
      root.removeAttribute(ACTIVE_ATTR);
      root.removeAttribute(NATIVE_ATTR);
      root.style.removeProperty(NATIVE_SIZE_VAR);
      listeners.abort();
      if (rafId && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (ro) {
        ro.disconnect();
      }
      if (mo) {
        mo.disconnect();
      }
      if (attrObserver) {
        attrObserver.disconnect();
      }
      for (const bar of bars) {
        bar.destroy();
      }
      root.removeAttribute(SURFACE_ATTR);
    }

    try {
      const pageBars = [createAxisController(root, "y"), createAxisController(root, "x")];
      bars.push(...pageBars);
      for (const box of boxes) {
        bars.push(createAxisController(root, box.getAttribute(BOX_ATTR), box));
      }

      /**
       * One pass over the bars that need it: every bar after a change of size or content (`all`), else only those that
       * scrolled. All reads come before all writes.
       */
      const runPass = (all) => {
        if (tornDown) {
          return;
        }
        try {
          if (all && htmlBreaksFixedPositioning(root)) {
            teardown();
            return;
          }
          // Read phase. The tone is read again on a full pass, or when a hidden thumb is about to show.
          const due = all ? bars : Array.from(scrolled);
          const measured = due.map((bar) => bar.read());
          const reveals = due.some((bar, i) => scrolled.has(bar) && bar.willReveal(measured[i]));
          const tone = all || reveals ? detectSurfaceTone() : null;
          // Write phase.
          if (tone && root.getAttribute(SURFACE_ATTR) !== tone) {
            root.setAttribute(SURFACE_ATTR, tone);
          }
          due.forEach((bar, i) => (scrolled.has(bar) ? bar.applyScroll(measured[i]) : bar.write(measured[i])));
          scrolled.clear();
        } catch {
          teardown();
        }
      };

      const schedulePass = () => {
        if (tornDown || rafId) {
          return;
        }
        const run = () => {
          rafId = 0;
          const all = updateAll;
          updateAll = false;
          runPass(all);
        };
        if (typeof window.requestAnimationFrame === "function") {
          rafId = window.requestAnimationFrame(run);
        } else {
          run();
        }
      };

      const scheduleUpdate = () => {
        updateAll = true;
        schedulePass();
      };

      /** Notes that these bars' content scrolled; the next frame measures them. */
      const listenForScroll = (target, itsBars) => {
        const onScroll = () => {
          itsBars.forEach((bar) => scrolled.add(bar));
          schedulePass();
        };
        target.addEventListener("scroll", onScroll, { passive: true, signal: listeners.signal });
      };

      // Run the first full read/write pass BEFORE hiding the native scrollbar so any failure fails open cleanly.
      runPass(true);
      if (tornDown) {
        return;
      }

      syncNativeBarSize(root);
      window.addEventListener("resize", () => syncNativeBarSize(root), { passive: true, signal: listeners.signal });
      listenForScroll(window, pageBars);
      if (document.body) {
        listenForScroll(document.body, pageBars);
      }
      boxes.forEach((box, i) => listenForScroll(box, [bars[pageBars.length + i]]));
      window.addEventListener("resize", scheduleUpdate, { passive: true, signal: listeners.signal });

      if (typeof ResizeObserver === "function") {
        ro = new ResizeObserver(scheduleUpdate);
        ro.observe(root);
        if (document.body) {
          ro.observe(document.body);
        }
        for (const box of boxes) {
          ro.observe(box);
        }
      }

      if (typeof MutationObserver === "function" && document.body) {
        mo = new MutationObserver(scheduleUpdate);
        mo.observe(document.body, { childList: true, subtree: true, characterData: true });
      }

      if (typeof MutationObserver === "function") {
        attrObserver = new MutationObserver(scheduleUpdate);
        attrObserver.observe(root, { attributes: true, attributeFilter: ["class", "style"] });
        if (document.body) {
          attrObserver.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
        }
      }

      // Only hide native scrollbars once the initial pass, tracks, and listeners are all in place.
      root.setAttribute(ACTIVE_ATTR, "1");
    } catch {
      // Fail open: remove tracks, listeners, and active attribute so native scrollbars stay intact.
      teardown();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
