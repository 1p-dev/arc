import { describe, expect, it } from "vitest";
import {
  buildPreviewRefreshUrl,
  normaliseWorkspacePreviewPath,
  workspacePreviewPathsMatch,
} from "@/components/right-panel/preview-utils";

describe("preview-utils", () => {
  it("adds a cache-busting token to absolute URLs", () => {
    expect(buildPreviewRefreshUrl("https://example.com/demo", "123")).toBe(
      "https://example.com/demo?__aa_preview_rev=123",
    );
    expect(buildPreviewRefreshUrl("https://example.com/demo?x=1", "456")).toBe(
      "https://example.com/demo?x=1&__aa_preview_rev=456",
    );
  });

  it("normalises preview paths before comparing them", () => {
    expect(normaliseWorkspacePreviewPath(".\\site\\index.html")).toBe("site/index.html");
    expect(normaliseWorkspacePreviewPath("/site//index.html")).toBe("site/index.html");
    expect(workspacePreviewPathsMatch("site/index.html", ".\\site\\index.html")).toBe(true);
    expect(workspacePreviewPathsMatch("site/index.html", "site/app.js")).toBe(false);
  });
});
