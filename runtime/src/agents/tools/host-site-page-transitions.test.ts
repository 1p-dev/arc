import { describe, expect, it } from "vitest";
import { PAGE_TRANSITIONS_STYLE, withPageTransitions } from "./host-site-page-transitions.js";

const serve = (html: string) => withPageTransitions(Buffer.from(html, "utf8")).toString("utf8");

describe("withPageTransitions", () => {
  it("opts the page into same-origin view transitions, instant under reduced motion", () => {
    expect(PAGE_TRANSITIONS_STYLE).toContain("@view-transition{navigation:auto}");
    expect(PAGE_TRANSITIONS_STYLE).toContain("prefers-reduced-motion:reduce");
  });

  it("goes first in the head, whatever the head's attributes or case", () => {
    expect(serve('<!doctype html><html><HEAD lang="en"><meta charset="utf-8"></HEAD></html>')).toBe(
      `<!doctype html><html><HEAD lang="en">${PAGE_TRANSITIONS_STYLE}<meta charset="utf-8"></HEAD></html>`,
    );
  });

  it("does not take a <header> for the head", () => {
    expect(serve("<body><header>x</header></body>")).toBe("<body><header>x</header></body>");
  });

  it("leaves a page with no head as it was, so nothing lands ahead of its doctype", () => {
    expect(serve("<!doctype html><h1>live</h1>")).toBe("<!doctype html><h1>live</h1>");
  });

  it("keeps the page's other characters intact", () => {
    expect(serve("<head></head><p>Café · £5 ↗</p>")).toBe(`<head>${PAGE_TRANSITIONS_STYLE}</head><p>Café · £5 ↗</p>`);
  });
});
