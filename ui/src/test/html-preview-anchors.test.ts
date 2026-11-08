/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { pointInPageLinksAtFrame } from "@/components/workspace/html-preview-anchors";

// An HTML preview's `#footer` link resolved against Player One's chat address, so the sandboxed srcdoc frame tried
// to load Player One and showed "refused to connect" (operator, 2026-11-08). In-page links now name the frame itself.

describe("pointInPageLinksAtFrame", () => {
  it("points in-page links at the frame and leaves every other link alone", () => {
    const html = [
      "<!doctype html><html><head></head><body>",
      '<a id="a" href="#footer">Footer</a>',
      '<a id="b" href="#">Top</a>',
      '<a id="c" href=" #contact ">Contact</a>',
      '<a id="d" href="about.html#team">Team</a>',
      '<a id="e" href="https://example.com/#x">Out</a>',
      '<map><area id="f" href="#map" alt="m"></map>',
      '<a id="g">No href</a>',
      '<footer id="footer"></footer>',
      "</body></html>",
    ].join("");
    const out = pointInPageLinksAtFrame(html);
    const doc = new DOMParser().parseFromString(out, "text/html");
    const href = (id: string) => doc.getElementById(id)?.getAttribute("href");
    expect(href("a")).toBe("about:srcdoc#footer");
    expect(href("b")).toBe("about:srcdoc#");
    expect(href("c")).toBe("about:srcdoc#contact");
    expect(href("d")).toBe("about.html#team");
    expect(href("e")).toBe("https://example.com/#x");
    expect(href("f")).toBe("about:srcdoc#map");
    expect(href("g")).toBeNull();
    // The page keeps standards mode.
    expect(out.startsWith("<!DOCTYPE html>")).toBe(true);
  });

  it("returns a page with no in-page links exactly as written", () => {
    const html = '<p>Hello <a href="other.html">there</a></p>';
    expect(pointInPageLinksAtFrame(html)).toBe(html);
  });
});
