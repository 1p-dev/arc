import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  DEVICE_VIEWPORT_TAG,
  HOSTED_PAGE_LOCATION_CHANNEL,
  LOCATION_REPORT_SCRIPT,
  withHostedPageHead,
} from "./host-site-page-head.js";

const serve = (html: string) => withHostedPageHead(Buffer.from(html, "utf8")).toString("utf8");

describe("withHostedPageHead", () => {
  it("gives a page with no viewport tag the device's width, and reports where it is, first in the head", () => {
    expect(serve('<!doctype html><html><HEAD lang="en"><title>t</title></HEAD></html>')).toBe(
      `<!doctype html><html><HEAD lang="en">${DEVICE_VIEWPORT_TAG}${LOCATION_REPORT_SCRIPT}<title>t</title></HEAD></html>`,
    );
  });

  it("keeps a page's own viewport tag, whatever its quoting or case", () => {
    for (const tag of ['<meta name="viewport" content="width=600">', "<META NAME=viewport content='width=600'>"]) {
      const out = serve(`<head>${tag}</head>`);
      expect(out, tag).toBe(`<head>${LOCATION_REPORT_SCRIPT}${tag}</head>`);
    }
  });

  it("leaves a page with no head as it was, and does not take a <header> for one", () => {
    expect(serve("<!doctype html><h1>live</h1>")).toBe("<!doctype html><h1>live</h1>");
    expect(serve("<body><header>x</header></body>")).toBe("<body><header>x</header></body>");
  });

  it("reports only when framed, on its own channel, and never throws into the page", () => {
    expect(LOCATION_REPORT_SCRIPT).toContain("window.parent!==window");
    expect(LOCATION_REPORT_SCRIPT).toContain(JSON.stringify(HOSTED_PAGE_LOCATION_CHANNEL));
    expect(LOCATION_REPORT_SCRIPT).toContain("try{");
    expect(LOCATION_REPORT_SCRIPT).toContain("catch(e){}");
  });

  it("posts the page's path, query and fragment to the window framing it", () => {
    const posted: unknown[] = [];
    const parent = { postMessage: (message: unknown, target: string) => posted.push({ message, target }) };
    const location = { pathname: "/__files__/abc/about.html", search: "?tab=2", hash: "#team" };
    const body = LOCATION_REPORT_SCRIPT.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
    vm.runInNewContext(body, { window: { parent }, location });
    expect(posted).toEqual([
      {
        message: { channel: HOSTED_PAGE_LOCATION_CHANNEL, location: "/__files__/abc/about.html?tab=2#team" },
        target: "*",
      },
    ]);
    const alone: unknown[] = [];
    const top = { postMessage: (message: unknown) => alone.push(message) } as {
      postMessage: (m: unknown) => void;
      parent?: unknown;
    };
    top.parent = top;
    vm.runInNewContext(body, { window: top, location });
    expect(alone).toEqual([]);
  });

  it("keeps the page's other characters intact", () => {
    expect(serve('<head><meta name="viewport" content="x"></head><p>Café · £5 ↗</p>')).toBe(
      `<head>${LOCATION_REPORT_SCRIPT}<meta name="viewport" content="x"></head><p>Café · £5 ↗</p>`,
    );
  });
});
