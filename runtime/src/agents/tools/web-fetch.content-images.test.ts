/**
 * The pictures in a page's content, for a page that names no preview
 * (`extractContentImages`), and which of them could be its preview
 * (`contentPreviewCandidates`): the article's photo, never the site's logo,
 * an icon, a byline face, a tracking pixel or a share button.
 */
import { describe, expect, it } from "vitest";
import { extractContentImages } from "./web-fetch-utils.js";
import { contentPreviewCandidates } from "./web-fetch.js";

const PAGE = "https://news.example.org/2026/10/story";

describe("extractContentImages", () => {
  it("reads each <img> in order, resolved against the page, with its declared size and words", () => {
    const html = [
      '<img src="/a.jpg" width="1200" height="800" alt="The pier" class="lead">',
      "<IMG SRC='//cdn.example.org/b.png' ID=chart>",
      '<img src="https://cdn.example.org/c.webp?w=900&amp;h=600">',
    ].join("\n");
    expect(extractContentImages(html, PAGE)).toEqual([
      { src: "https://news.example.org/a.jpg", width: 1200, height: 800, words: "The pier lead " },
      { src: "https://cdn.example.org/b.png", words: "  chart" },
      { src: "https://cdn.example.org/c.webp?w=900&h=600", words: "  " },
    ]);
  });

  it("takes a lazy-loaded picture's real address, not its placeholder", () => {
    const html = '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/real.jpg" alt="x">';
    expect(extractContentImages(html, PAGE).map((image) => image.src)).toEqual(["https://news.example.org/real.jpg"]);
    expect(extractContentImages('<img src="data:image/png;base64,AAAA">', PAGE)).toEqual([]);
  });

  it("chooses a srcset width near a large card picture, and reads it as the width", () => {
    const html = '<img src="/s.jpg" srcset="/s-480.jpg 480w, /s-1200.jpg 1200w, /s-2400.jpg 2400w">';
    expect(extractContentImages(html, PAGE)).toEqual([
      { src: "https://news.example.org/s-1200.jpg", width: 1200, words: "  " },
    ]);
    expect(extractContentImages('<img srcset="/big-3000.jpg 3000w, /big-2000.jpg 2000w">', PAGE)[0]?.src).toBe(
      "https://news.example.org/big-2000.jpg",
    );
    expect(extractContentImages('<img srcset="/d1.jpg 1x, /d2.jpg 2x">', PAGE)[0]?.src).toBe(
      "https://news.example.org/d2.jpg",
    );
  });

  it("skips what is not an <img>, an address that does not parse, and a repeat", () => {
    const html = '<imgx src="/no.jpg"><img src="http://[bad"><img src="/same.jpg"><img src="/same.jpg">';
    expect(extractContentImages(html, PAGE).map((image) => image.src)).toEqual(["https://news.example.org/same.jpg"]);
  });

  it("reads at most 24 pictures, and stays linear on a hostile page", () => {
    const many = Array.from({ length: 40 }, (_, i) => `<img src="/p${i}.jpg">`).join("");
    expect(extractContentImages(many, PAGE)).toHaveLength(24);
    const start = performance.now();
    expect(extractContentImages("<img ".repeat(100_000), PAGE)).toEqual([]);
    expect(extractContentImages(`<img src="${"a ".repeat(200_000)}">`, PAGE)).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });
});

describe("contentPreviewCandidates", () => {
  const image = (src: string, extra: { width?: number; height?: number; words?: string } = {}) => ({
    src,
    words: "",
    ...extra,
  });

  it("keeps a photo the tag sizes large, or an address that says photo", () => {
    expect(
      contentPreviewCandidates([
        image("https://cdn.example.org/a.png", { width: 800, height: 450 }),
        image("https://cdn.example.org/b.jpg"),
        image("https://cdn.example.org/c.webp"),
        image("https://cdn.example.org/render?w=1200"),
      ]),
    ).toEqual([
      "https://cdn.example.org/a.png",
      "https://cdn.example.org/b.jpg",
      "https://cdn.example.org/c.webp",
      "https://cdn.example.org/render?w=1200",
    ]);
  });

  it("never offers the page's furniture", () => {
    expect(
      contentPreviewCandidates([
        image("https://cdn.example.org/brand/logo.jpg"),
        image("https://cdn.example.org/static/site-logo.png", { width: 600, height: 300 }),
        image("https://cdn.example.org/favicon-512.jpg"),
        image("https://cdn.example.org/icons/ferry.jpg"),
        image("https://cdn.example.org/people/jane.jpg", { words: "Jane Doe author-avatar " }),
        image("https://cdn.example.org/s.jpg", { words: " share-button " }),
        image("https://cdn.example.org/t.jpg", { width: 1, height: 1 }),
        image("https://cdn.example.org/thumb.jpg", { width: 150, height: 100 }),
        image("https://cdn.example.org/narrow.jpg", { width: 120 }),
        image("https://cdn.example.org/chart.png"),
        image("https://cdn.example.org/anim.gif"),
      ]),
    ).toEqual([]);
  });

  it("offers only what the card check accepts, once", () => {
    expect(
      contentPreviewCandidates([
        image("http://cdn.example.org/plain.jpg"),
        image("https://10.0.0.8/inside.jpg"),
        image("https://printer.local/scan.jpg"),
        image("https://cdn.example.org/vector.svg", { width: 800, height: 600 }),
        image("https://cdn.example.org/ok.jpg"),
        image("https://cdn.example.org/ok.jpg"),
      ]),
    ).toEqual(["https://cdn.example.org/ok.jpg"]);
  });
});
