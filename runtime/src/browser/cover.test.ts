/**
 * The page's hit test for the control the loop chose. The probe runs in the
 * page, so it is exercised here over a stand-in document.
 */
import { afterEach, describe, expect, it } from "vitest";
import { COVER_ATTRIBUTE, coverProbeInPage } from "./cover.js";

type Node = {
  tagName?: string;
  attrs?: Record<string, string>;
  position?: string;
  parent?: Node | null;
  rect?: { left: number; top: number; width: number; height: number };
  tagged?: boolean;
};

const el = (node: Node): Element => {
  const self = {
    ...node,
    tagName: node.tagName ?? "DIV",
    parentElement: node.parent ? el(node.parent) : null,
    parentNode: node.parent ? el(node.parent) : null,
    getRootNode: () => globals.document,
    getAttribute: (name: string) => node.attrs?.[name] ?? null,
    setAttribute: (name: string) => {
      if (name === COVER_ATTRIBUTE) {
        node.tagged = true;
      }
    },
    removeAttribute: () => {},
    getBoundingClientRect: () => node.rect ?? { left: 10, top: 10, width: 100, height: 40 },
    contains: (other: unknown) => other === self,
  };
  return self as unknown as Element;
};

const globals = globalThis as Record<string, unknown>;
function pageWith(top: Element | null) {
  globals.innerWidth = 1280;
  globals.innerHeight = 900;
  globals.document = { body: {}, elementFromPoint: () => top, querySelectorAll: () => [] };
  globals.getComputedStyle = (node: { position?: string }) => ({ position: node.position ?? "static" });
}
afterEach(() => {
  delete globals.document;
  delete globals.getComputedStyle;
});

describe("what covers a control", () => {
  it("says nothing covers a control that is on top itself, or holds what is on top", () => {
    const button = el({});
    pageWith(button);
    expect(coverProbeInPage(button, COVER_ATTRIBUTE)).toBe(false);
  });

  it("says nothing covers a control with no size", () => {
    pageWith(el({}));
    expect(coverProbeInPage(el({ rect: { left: 0, top: 0, width: 0, height: 0 } }), COVER_ATTRIBUTE)).toBe(false);
  });

  it("tags the outermost fixed ancestor of what is on top, and says it is not a dialog", () => {
    const banner: Node = { position: "fixed" };
    const inner: Node = { parent: banner };
    pageWith(el(inner));
    expect(coverProbeInPage(el({}), COVER_ATTRIBUTE)).toEqual({ dialog: false });
    expect(banner.tagged).toBe(true);
  });

  it("says a covering element that marks itself a dialog is one", () => {
    for (const attrs of [{ role: "dialog" }, { "aria-modal": "true" }] as Array<Record<string, string>>) {
      const dialog: Node = { attrs };
      pageWith(el({ parent: dialog }));
      expect(coverProbeInPage(el({}), COVER_ATTRIBUTE)).toEqual({ dialog: true });
    }
    pageWith(el({ tagName: "DIALOG" }));
    expect(coverProbeInPage(el({}), COVER_ATTRIBUTE)).toEqual({ dialog: true });
  });

  it("says nothing covers it when nothing is on top at its centre", () => {
    pageWith(null);
    expect(coverProbeInPage(el({}), COVER_ATTRIBUTE)).toBe(false);
  });

  it("hit-tests a control inside a shadow root in its own root, and does not take its host for a cover", () => {
    const host: Node = { tagName: "CONSENT-WIDGET" };
    const control = el({ rect: { left: 10, top: 10, width: 100, height: 40 } });
    const shadow = { host: el(host), elementFromPoint: () => control };
    (control as unknown as { getRootNode: () => unknown }).getRootNode = () => shadow;
    pageWith(el(host));
    // Inside its shadow root the control is on top of itself, so nothing covers it.
    expect(coverProbeInPage(control, COVER_ATTRIBUTE)).toBe(false);
  });
});
