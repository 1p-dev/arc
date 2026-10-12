import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The page refuses the browser's overscroll: no back or forward swipe, no pull to refresh. In Chrome only html's
 * overscroll-behavior does that (it is the viewport's). A scroll container on a swipe's way to html with `contain` or
 * `none` across stops the swipe short of it; the page then reports no overscroll and Chrome takes a sideways swipe for
 * its back swipe. body is such a container (html and body both have `overflow: hidden`), and its `none` sent every
 * swipe in the page's flow (the thread, the composer, the top bar) to the back gesture: 8 of 9 probes on the
 * shell-phone gallery at 390 with touch, 0 of 9 with body at auto (lane strip-overscroll,
 * `.local/cards-shots/strip-overscroll/tools/shellswipe.mjs`; the live phone recheck's D2-obs on mai's thread).
 */

/** Every rule of index.css whose selector list is exactly `selector`, at any depth (the base layer among them). */
function blocks(selector: string): string[] {
  const css = readFileSync(path.join(process.cwd(), "src/index.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  const walk = (text: string) => {
    let index = 0;
    for (;;) {
      const open = text.indexOf("{", index);
      if (open < 0) return;
      let depth = 1;
      let cursor = open + 1;
      for (; depth > 0; cursor += 1) {
        if (text[cursor] === "{") depth += 1;
        if (text[cursor] === "}") depth -= 1;
      }
      const head = text.slice(index, open).trim();
      const body = text.slice(open + 1, cursor - 1);
      if (head.startsWith("@")) walk(body);
      else if (head.split(",").map((s) => s.trim()).join(", ") === selector) out.push(body);
      index = cursor;
    }
  };
  walk(css);
  return out;
}
const overscroll = (body: string) => /overscroll-behavior(?:-x)?\s*:\s*([^;]+)/.exec(body)?.[1].trim() ?? null;

describe("the page's overscroll", () => {
  it("is refused on html, the viewport's own", () => {
    expect([...blocks("html"), ...blocks("html, body")].map(overscroll)).toContain("none");
  });

  it("is left at auto on body, so a swipe in the page's flow reaches html", () => {
    expect(blocks("body").map(overscroll).filter(Boolean)).toEqual(["auto"]);
    // html and body share their height and overflow, not their overscroll.
    for (const shared of blocks("html, body")) expect(overscroll(shared)).toBeNull();
  });

  // In the installed app #root is the fixed page and a scroll container on every swipe's way to html (#873), where
  // body stands in a tab: `none` there sent 9 of 10 sideways probes on the shell-phone gallery to the back gesture,
  // `auto none` 0 of 10 (lanes strip-overscroll and shell-swipe, `?app=installed`). Down it stays refused.
  it("is passed on across by the installed app's #root, and refused down", () => {
    expect(blocks("html.installed-app #root").map(overscroll).filter(Boolean)).toEqual(["auto none"]);
  });
});
