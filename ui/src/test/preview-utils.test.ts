import { describe, expect, it } from "vitest";
import {
  buildPreviewRefreshUrl,
  normaliseWorkspacePreviewPath,
  shouldReloadFilePreview,
  shouldReloadWorkspacePreview,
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

  it("reloads a file preview only for that file or an explicit full sync", () => {
    expect(shouldReloadFilePreview({ path: "slides/deck.pptx" }, "slides/deck.pptx")).toBe(true);
    expect(shouldReloadFilePreview({ paths: ["notes.md", "slides/deck.pptx"] }, "slides/deck.pptx")).toBe(true);
    expect(shouldReloadFilePreview({ path: "captures/session.json" }, "slides/deck.pptx")).toBe(false);
    expect(shouldReloadFilePreview({ action: "fs_change", origin: "watcher" }, "slides/deck.pptx")).toBe(false);
    expect(shouldReloadFilePreview({ action: "sync_all", origin: "sync" }, "slides/deck.pptx")).toBe(true);
  });

  it("ignores pathless watcher noise for whole-workspace URL previews", () => {
    expect(shouldReloadWorkspacePreview({ action: "fs_change", origin: "watcher" })).toBe(false);
    expect(shouldReloadWorkspacePreview({ path: "site/index.html", origin: "watcher" })).toBe(true);
    expect(shouldReloadWorkspacePreview({ action: "sync_all", origin: "sync" })).toBe(true);
  });
});
