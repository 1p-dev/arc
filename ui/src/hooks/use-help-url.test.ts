import { afterEach, describe, expect, it, vi } from "vitest";
import { openHelp } from "./use-help-url";

// #142: the Help affordance must open a new WINDOW, not a browser tab. The old
// call passed features "noopener,noreferrer" only; the window-open algorithm
// strips those tokens first, leaving an empty features string that requests no
// popup, so browsers open a tab. openHelp must pass a geometry/popup features
// string (while keeping the noopener/noreferrer security tokens).

describe("openHelp (#142)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("opens the help URL in a popup window with geometry, not a bare tab", () => {
    const spy = vi.spyOn(window, "open").mockReturnValue(null);
    openHelp("https://host.example.com/help/");

    expect(spy).toHaveBeenCalledTimes(1);
    const [url, target, features] = spy.mock.calls[0];
    expect(url).toBe("https://host.example.com/help/");
    expect(target).toBe("_blank");
    // A real window requires a geometry/popup token; "noopener,noreferrer" alone
    // would be stripped to nothing and open a tab.
    expect(features).toMatch(/\bwidth=\d+/);
    expect(features).toMatch(/\bheight=\d+/);
    expect(features).toContain("popup");
    // Security tokens must survive.
    expect(features).toContain("noopener");
    expect(features).toContain("noreferrer");
  });
});
