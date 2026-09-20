import { describe, expect, it } from "vitest";
import { autoAttachFilterFor, CDP_AUTO_ATTACH_EXCLUSIONS } from "./shims.js";

/**
 * The auto-attach filter, read off the browser's own user agent.
 *
 * `attach` carries the user agent up precisely so the relay does not have to
 * guess here: the catch-all entry does nothing before Chrome 126 and is what
 * makes out-of-process frames discoverable from 126 on.
 */
describe("the auto-attach filter", () => {
  const CHROME_141 =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

  it("excludes the two target types a tab attachment cannot hold", () => {
    expect([...CDP_AUTO_ATTACH_EXCLUSIONS]).toEqual([
      { exclude: true, type: "browser" },
      { exclude: true, type: "tab" },
    ]);
  });

  it("adds the catch-all on a browser new enough for it to mean anything", () => {
    expect(autoAttachFilterFor(CHROME_141)).toEqual([
      { exclude: true, type: "browser" },
      { exclude: true, type: "tab" },
      {},
    ]);
    expect(autoAttachFilterFor(CHROME_141.replace("Chrome/141", "Chrome/126"))).toHaveLength(3);
  });

  it("leaves it off a browser where it does nothing", () => {
    expect(autoAttachFilterFor(CHROME_141.replace("Chrome/141", "Chrome/125"))).toEqual([
      { exclude: true, type: "browser" },
      { exclude: true, type: "tab" },
    ]);
  });

  it("treats a user agent it cannot read as current, which is the safe way round", () => {
    // Every browser the extension installs on is past 126, and the catch-all's
    // only cost on an older one is being ignored. Guessing the other way would
    // silently stop cross-site frames attaching.
    expect(autoAttachFilterFor("")).toHaveLength(3);
    expect(autoAttachFilterFor("Brave/1.2 something else")).toHaveLength(3);
  });
});
