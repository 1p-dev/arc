/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { htmlAssetPaths, rewriteHtmlAssets } from "@/components/workspace/html-asset-urls";

// An HTML file previewed in a tab loads its own stylesheets, scripts and
// pictures from its workspace folder (operator, 2026-10-13: the demo site
// showed bare because style.css and main.js resolved against Player One's page).

const sign = async (path: string) => `https://player-one.test/__jobs__/workspace-file?path=${encodeURIComponent(path)}&sig=x`;

describe("rewriteHtmlAssets", () => {
  it("points relative stylesheets, scripts, pictures and sources at the workspace, and leaves the rest alone", async () => {
    const html = [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="style.css">',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
      '<script src="./js/main.js"></script>',
      "</head><body>",
      '<img src="../shared/logo.png" srcset="img/a.png 1x, img/a@2x.png 2x">',
      '<a href="about.html">About</a>',
      '<img src="data:image/png;base64,AAAA">',
      '<video src="media/clip.mp4" poster="media/poster.jpg"></video>',
      "</body></html>",
    ].join("");
    const out = await rewriteHtmlAssets(html, "site/pages", sign);
    const doc = new DOMParser().parseFromString(out, "text/html");
    const links = doc.querySelectorAll("link");
    expect(links[0].getAttribute("href")).toBe(await sign("site/pages/style.css"));
    expect(links[1].getAttribute("href")).toBe("https://fonts.googleapis.com/css2?family=Inter");
    expect(doc.querySelector("script")?.getAttribute("src")).toBe(await sign("site/pages/js/main.js"));
    const [logo, inline] = Array.from(doc.querySelectorAll("img"));
    expect(logo.getAttribute("src")).toBe(await sign("site/shared/logo.png"));
    expect(logo.getAttribute("srcset")).toBe(`${await sign("site/pages/img/a.png")} 1x, ${await sign("site/pages/img/a@2x.png")} 2x`);
    expect(inline.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    // A link to another page is not something the page loads.
    expect(doc.querySelector("a")?.getAttribute("href")).toBe("about.html");
    expect(doc.querySelector("video")?.getAttribute("src")).toBe(await sign("site/pages/media/clip.mp4"));
    expect(doc.querySelector("video")?.getAttribute("poster")).toBe(await sign("site/pages/media/poster.jpg"));
    expect(out.startsWith("<!DOCTYPE html>")).toBe(true);
  });

  it("never reaches above the workspace, and returns a page with nothing to point as it was", async () => {
    const out = await rewriteHtmlAssets('<img src="../../etc/passwd">', "site", sign);
    expect(out).toBe('<img src="../../etc/passwd">');
    const plain = "<p>Hello</p>";
    expect(await rewriteHtmlAssets(plain, "", sign)).toBe(plain);
  });
});

// The file tab redraws a page only for the files it loads, so this names the same ones rewriteHtmlAssets points at.
describe("htmlAssetPaths", () => {
  it("names the workspace files the page loads: link href, script src, img src and srcset, source, video src and poster", () => {
    const html = [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="style.css">',
      '<script src="./js/main.js"></script>',
      "</head><body>",
      '<img src="../shared/logo.png" srcset="img/a.png 1x, img/a@2x.png 2x">',
      '<picture><source srcset="img/wide.webp 800w"><img src="/top/root.png"></picture>',
      '<video src="media/clip.mp4" poster="media/poster.jpg"></video>',
      "</body></html>",
    ].join("");
    expect([...htmlAssetPaths(html, "site/pages")].sort()).toEqual([
      "site/pages/img/a.png",
      "site/pages/img/a@2x.png",
      "site/pages/img/wide.webp",
      "site/pages/js/main.js",
      "site/pages/media/clip.mp4",
      "site/pages/media/poster.jpg",
      "site/pages/style.css",
      "site/shared/logo.png",
      "top/root.png",
    ]);
  });

  it("leaves out data:, https: and protocol-relative sources, links to other pages and in-page anchors", () => {
    const html = [
      '<img src="data:image/png;base64,AAAA">',
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">',
      '<script src="//cdn.example.com/x.js"></script>',
      '<img src="" srcset="">',
      '<a href="about.html">About</a>',
      '<a href="#top">Top</a>',
    ].join("");
    expect(htmlAssetPaths(html, "site").size).toBe(0);
  });

  it("collapses ../ against the folder, never names a path above the workspace, and decodes escaped names", () => {
    const html = '<img src="../../logo.png"><img src="../../../etc/passwd"><img src="my%20pic.png">';
    expect([...htmlAssetPaths(html, "site/pages")].sort()).toEqual(["logo.png", "site/pages/my pic.png"]);
  });

  it("names the files beside a page at the workspace root", () => {
    expect([...htmlAssetPaths('<img src="otto.webp"><link href="css/a.css">', "")].sort()).toEqual(["css/a.css", "otto.webp"]);
  });

  it("names a file the page loads with a version query as the file, since a ?v=2 is no part of its path", () => {
    expect([...htmlAssetPaths('<img src="otto.webp?v=2"><link rel="stylesheet" href="css/a.css?rev=9">', "site")].sort()).toEqual([
      "site/css/a.css",
      "site/otto.webp",
    ]);
  });
});

describe("a page with a version query on a picture", () => {
  it("points the picture at the file, not at a path with the query in its name", async () => {
    const out = await rewriteHtmlAssets('<img src="otto.webp?v=2">', "site", sign);
    expect(new DOMParser().parseFromString(out, "text/html").querySelector("img")?.getAttribute("src")).toBe(await sign("site/otto.webp"));
  });
});

// Naming the files a page loads and pointing them at the workspace read the same page: it is parsed once per text.
describe("parsing a page's text", () => {
  it("happens once for the names of the files it loads and the rewrite, and again for a different text", async () => {
    const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
    try {
      const html = '<img src="parsed-once.webp"><p>parse once</p>';
      expect([...htmlAssetPaths(html, "site")]).toEqual(["site/parsed-once.webp"]);
      await rewriteHtmlAssets(html, "site", sign);
      expect(parse).toHaveBeenCalledTimes(1);

      expect([...htmlAssetPaths('<img src="parsed-twice.webp">', "site")]).toEqual(["site/parsed-twice.webp"]);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      parse.mockRestore();
    }
  });
});
