import { describe, expect, it } from "vitest";
import { appTabForUrl } from "./app-source.js";

/**
 * An Arc app's own page asked for as a URL tab: the page is the Control UI, which no frame may hold, so the side
 * panel shows the app itself (A-1123-01). Only `/apps/arc/<name>` counts, by its path alone.
 */
describe("the app tab a URL stands for", () => {
  it("is the app for its page, as a path or an absolute address, with or without a trailing slash", () => {
    for (const url of [
      "/apps/arc/arc-live",
      "/apps/arc/arc-live/",
      "https://mai.example/apps/arc/arc-live",
      "http://localhost:5173/apps/arc/arc-live?x=1#y",
    ]) {
      expect(appTabForUrl(url), url).toEqual({ appName: "arc-live" });
    }
  });

  it("is nothing for any other address, a crafted one included", () => {
    for (const url of [
      "/apps/arc/",
      "/apps/arc/Arc-Live",
      "/apps/arc/arc-live/extra",
      "/apps/project/p1/arc-live",
      "/apps/arc/..%2Fsettings",
      "/apps/arc/arc-live%2F..",
      "/__files__/apps/arc/arc-live",
      "javascript:/apps/arc/arc-live",
      "file:///apps/arc/arc-live",
      `/apps/arc/${"a".repeat(41)}`,
      "/".repeat(3000),
      "",
    ]) {
      expect(appTabForUrl(url), url).toBeNull();
    }
    expect(appTabForUrl(undefined)).toBeNull();
    expect(appTabForUrl({ toString: () => "/apps/arc/arc-live" })).toBeNull();
  });
});
