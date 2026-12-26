import { describe, expect, it } from "vitest";
import { hostedPageAssets, hostedPageFile } from "@/components/right-panel/hosted-page-files";

// The framed page names its own address, so nothing it says may lead to a file outside its site's folder.
describe("the workspace file behind a hosted page's address", () => {
  it("is the page in the site's folder, and a folder's index.html", () => {
    expect(hostedPageFile("/__files__/s/about.html?x=1#y", "shop")).toBe("shop/about.html");
    expect(hostedPageFile("https://content.example/__files__/s/my%20page.html", "shop")).toBe("shop/my page.html");
    expect(hostedPageFile("/__files__/s/menu/", "")).toBe("menu/index.html");
    expect(hostedPageFile("/__files__/s/", "shop")).toBe("shop/index.html");
    expect(hostedPageFile("/__files__/s", "shop")).toBe("shop/index.html");
  });

  it("is none for a path that leaves the site, no hosted page, or no folder", () => {
    for (const path of ["..%2fprivate.html", "a%2f..%2f..%2fprivate.html", "a%2f..", "..%5cprivate.html", "a%00.html", "%zz"]) {
      expect(hostedPageFile(`/__files__/s/${path}`, "shop"), path).toBeNull();
    }
    expect(hostedPageFile("/__files__/s/../../notes/private.html", "shop")).toBeNull();
    expect(hostedPageFile("https://example.com/", "shop")).toBeNull();
    expect(hostedPageFile("/__files__/s/", undefined)).toBeNull();
  });
});

describe("the files a hosted page loads", () => {
  const html = `<link rel="stylesheet" href="../css/a.css"><script src="/b.js"></script><script src="\\c.js"></script>
    <img src="../../d.png"><img src="..%2f..%2fe.png"><img srcset="f.png 1x, f2.png 2x"><img src="https://example.com/g.png">`;

  it("are those inside the site's folder alone", () => {
    expect([...hostedPageAssets(html, "shop/menu/index.html", "shop")].sort()).toEqual(["shop/css/a.css", "shop/menu/f.png", "shop/menu/f2.png"]);
    expect([...hostedPageAssets(html, "menu/index.html", "")].sort()).toEqual(["css/a.css", "menu/f.png", "menu/f2.png"]);
  });
});
