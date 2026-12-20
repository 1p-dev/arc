/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PAGE_HIDDEN_ATTR, markPageHidden } from "@/lib/page-hidden";

/**
 * Hidden-tab CSS animation suppression: when a tab is truly hidden, Blink's
 * DocumentTimeline stops ticking, so any CSS animation or transition started
 * while hidden keeps removed DOM rows alive until the tab is shown again.
 *
 * jsdom does not compute CSS styles or run CSS animations/transitions, so
 * these tests verify:
 *   1. `markPageHidden` toggles `data-page-hidden` on `<html>`, installs its
 *      `visibilitychange` listener once, cancels running CSS animations on
 *      hide, and settles finite CSS animations on show without replaying them
 *      or touching infinite spinners or JS Web Animations;
 *   2. `src/main.tsx` installs the guard before `createRoot`;
 *   3. `src/index.css` declares the `html[data-page-hidden]` rule covering
 *      elements and `::before`/`::after` pseudo-elements with
 *      `animation: none !important` and `transition: none !important`.
 */

const read = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

interface FakeAnimOptions {
  kind: "css-animation" | "css-transition" | "web-animation";
  endTime: number;
  playState?: AnimationPlayState;
  finishThrows?: boolean;
}

function fakeAnimation(opts: FakeAnimOptions): Animation & {
  cancel: ReturnType<typeof vi.fn>;
  finish: ReturnType<typeof vi.fn>;
} {
  const cancel = vi.fn();
  const finish = vi.fn(() => {
    if (opts.finishThrows) throw new DOMException("cannot finish", "InvalidStateError");
  });
  const base: Record<string, unknown> = {
    playState: opts.playState ?? "running",
    effect: {
      getComputedTiming: () => ({ endTime: opts.endTime }),
    },
    cancel,
    finish,
  };
  if (opts.kind === "css-animation") base.animationName = "bounce-in";
  if (opts.kind === "css-transition") base.transitionProperty = "opacity";
  return base as unknown as Animation & {
    cancel: ReturnType<typeof vi.fn>;
    finish: ReturnType<typeof vi.fn>;
  };
}

let hiddenValue = false;
let disposeGuard: (() => void) | null = null;
const hadGetAnimations = Object.prototype.hasOwnProperty.call(document, "getAnimations");
const originalGetAnimations = Object.getOwnPropertyDescriptor(document, "getAnimations");

function setDocumentHidden(hidden: boolean): void {
  hiddenValue = hidden;
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => hiddenValue,
  });
}

function stubDocumentGetAnimations(fn: () => Animation[]): void {
  Object.defineProperty(document, "getAnimations", {
    configurable: true,
    writable: true,
    value: fn,
  });
}

afterEach(() => {
  disposeGuard?.();
  disposeGuard = null;
  document.documentElement.removeAttribute(PAGE_HIDDEN_ATTR);
  delete (document as unknown as { hidden?: boolean }).hidden;
  hiddenValue = false;
  if (hadGetAnimations && originalGetAnimations) {
    Object.defineProperty(document, "getAnimations", originalGetAnimations);
  } else {
    delete (document as unknown as { getAnimations?: unknown }).getAnimations;
  }
  vi.restoreAllMocks();
});

describe("markPageHidden", () => {
  it("leaves <html> unmarked when the page starts visible and does not flush animations", () => {
    setDocumentHidden(false);
    const getAnimations = vi.fn(() => []);
    stubDocumentGetAnimations(getAnimations);

    disposeGuard = markPageHidden(document);

    expect(document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR)).toBe(false);
    expect(getAnimations).not.toHaveBeenCalled();
  });

  it("marks <html> immediately when the page starts hidden", () => {
    setDocumentHidden(true);

    disposeGuard = markPageHidden(document);

    expect(document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR)).toBe(true);
  });

  it("sets the marker on hide and clears it on show via visibilitychange", () => {
    setDocumentHidden(false);
    disposeGuard = markPageHidden(document);
    expect(document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR)).toBe(false);

    setDocumentHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR)).toBe(true);

    setDocumentHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR)).toBe(false);
  });

  it("installs the visibilitychange listener only once per document", () => {
    setDocumentHidden(false);
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");

    const firstDispose = markPageHidden(document);
    const secondDispose = markPageHidden(document);
    disposeGuard = firstDispose;

    const visibilityAdds = addSpy.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(visibilityAdds).toHaveLength(1);
    expect(secondDispose).toBe(firstDispose);

    firstDispose();
    disposeGuard = null;
    const visibilityRemoves = removeSpy.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(visibilityRemoves).toHaveLength(1);

    // After cleanup, a new call can install cleanly again.
    disposeGuard = markPageHidden(document);
    const totalAdds = addSpy.mock.calls.filter(([type]) => type === "visibilitychange");
    expect(totalAdds).toHaveLength(2);
  });

  it("cancels running CSS animations and transitions on hide while leaving JS Web Animations alone", () => {
    setDocumentHidden(false);
    const cssBounce = fakeAnimation({ kind: "css-animation", endTime: 300 });
    const cssSpin = fakeAnimation({ kind: "css-animation", endTime: Number.POSITIVE_INFINITY });
    const cssFade = fakeAnimation({ kind: "css-transition", endTime: 200 });
    const jsMotion = fakeAnimation({ kind: "web-animation", endTime: 280 });
    let attrAtFlush: boolean | null = null;

    stubDocumentGetAnimations(() => {
      attrAtFlush = document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR);
      return [cssBounce, cssSpin, cssFade, jsMotion];
    });

    disposeGuard = markPageHidden(document);

    setDocumentHidden(true);
    document.dispatchEvent(new Event("visibilitychange"));

    // The marker must already be on <html> before getAnimations() forces style recalc.
    expect(attrAtFlush).toBe(true);
    expect(cssBounce.cancel).toHaveBeenCalledTimes(1);
    expect(cssSpin.cancel).toHaveBeenCalledTimes(1);
    expect(cssFade.cancel).toHaveBeenCalledTimes(1);
    expect(jsMotion.cancel).not.toHaveBeenCalled();
  });

  it("settles finite CSS animations and transitions on show without replaying them, while letting infinite ones resume", () => {
    setDocumentHidden(true);
    disposeGuard = markPageHidden(document);

    const finiteEntrance = fakeAnimation({ kind: "css-animation", endTime: 300 });
    const throwingEntrance = fakeAnimation({ kind: "css-animation", endTime: 200, finishThrows: true });
    const secondEntrance = fakeAnimation({ kind: "css-animation", endTime: 120 });
    const finiteTransition = fakeAnimation({ kind: "css-transition", endTime: 150 });
    const infiniteSpinner = fakeAnimation({ kind: "css-animation", endTime: Number.POSITIVE_INFINITY });
    const pausedEntrance = fakeAnimation({ kind: "css-animation", endTime: 300, playState: "paused" });
    const alreadyFinished = fakeAnimation({ kind: "css-animation", endTime: 300, playState: "finished" });
    const jsMotion = fakeAnimation({ kind: "web-animation", endTime: 280 });
    let attrAtShowFlush: boolean | null = null;

    stubDocumentGetAnimations(() => {
      attrAtShowFlush = document.documentElement.hasAttribute(PAGE_HIDDEN_ATTR);
      return [
        finiteEntrance,
        throwingEntrance,
        secondEntrance,
        finiteTransition,
        infiniteSpinner,
        pausedEntrance,
        alreadyFinished,
        jsMotion,
      ];
    });

    setDocumentHidden(false);
    document.dispatchEvent(new Event("visibilitychange"));

    // The marker must be cleared BEFORE getAnimations() flushes style so restored CSS animations can be settled.
    expect(attrAtShowFlush).toBe(false);
    expect(finiteEntrance.finish).toHaveBeenCalledTimes(1);
    expect(throwingEntrance.finish).toHaveBeenCalledTimes(1);
    expect(secondEntrance.finish).toHaveBeenCalledTimes(1);
    expect(finiteTransition.finish).toHaveBeenCalledTimes(1);
    expect(infiniteSpinner.finish).not.toHaveBeenCalled();
    expect(pausedEntrance.finish).not.toHaveBeenCalled();
    expect(alreadyFinished.finish).not.toHaveBeenCalled();
    expect(jsMotion.finish).not.toHaveBeenCalled();
  });

  it("does not flush or settle animations on a redundant visible visibilitychange", () => {
    setDocumentHidden(false);
    const getAnimations = vi.fn(() => [fakeAnimation({ kind: "css-animation", endTime: 300 })]);
    stubDocumentGetAnimations(getAnimations);

    disposeGuard = markPageHidden(document);
    document.dispatchEvent(new Event("visibilitychange"));

    expect(getAnimations).not.toHaveBeenCalled();
  });
});

describe("hidden-tab CSS suppression wiring", () => {
  it("installs markPageHidden in main.tsx before createRoot", () => {
    const main = read("src/main.tsx");
    const callIdx = main.indexOf("markPageHidden();");
    const rootIdx = main.indexOf("createRoot(rootEl)");
    expect(callIdx).toBeGreaterThan(0);
    expect(callIdx).toBeLessThan(rootIdx);
  });

  it("suppresses CSS animations and transitions for elements and pseudo-elements under html[data-page-hidden] in index.css", () => {
    const css = read("src/index.css");
    const match = css.match(
      /html\[data-page-hidden\],\s*html\[data-page-hidden\] \*,\s*html\[data-page-hidden\] \*::before,\s*html\[data-page-hidden\] \*::after\s*\{([^}]*)\}/,
    );
    expect(match, "html[data-page-hidden] rule in src/index.css").not.toBeNull();
    const body = match![1];
    expect(body).toContain("animation: none !important;");
    expect(body).toContain("transition: none !important;");
  });
});
