/** @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import { rewriteHtmlAssets } from "@/components/workspace/html-asset-urls";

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
