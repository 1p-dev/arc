import { describe, expect, it } from "vitest";
import {
  buildPreviewRefreshUrl,
  normaliseWorkspacePreviewPath,
  shouldReloadFilePreview,
  shouldReloadHtmlFilePreview,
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

  it("reloads an HTML page only for itself, a file it loads, a truncated list or a full sync", () => {
    const assets = new Set(["site/otto.webp", "site/css/style.css"]);
    expect(shouldReloadHtmlFilePreview({ path: "site/index.html" }, "site/index.html", assets)).toBe(true);
    expect(shouldReloadHtmlFilePreview({ paths: ["notes.md", "site/css/style.css"] }, "site/index.html", assets)).toBe(true);
    expect(shouldReloadHtmlFilePreview({ path: ".\\site\\otto.webp" }, "site/index.html", assets)).toBe(true);
    expect(shouldReloadHtmlFilePreview({ paths: ["a.txt"], pathsTruncated: true }, "site/index.html", assets)).toBe(true);
    expect(shouldReloadHtmlFilePreview({ action: "sync_all", origin: "sync" }, "site/index.html", assets)).toBe(true);
  });

  it("ignores a write beside an HTML page that the page does not load, in its folder, a subfolder or anywhere else", () => {
    const assets = new Set(["site/otto.webp"]);
    for (const path of ["site/notes.txt", "site/old/notes.txt", "site/old/otto.webp", "site-archive/otto.webp", "captures/session.json"]) {
      expect(shouldReloadHtmlFilePreview({ path }, "site/index.html", assets)).toBe(false);
    }
    expect(shouldReloadHtmlFilePreview({ action: "fs_change", origin: "watcher" }, "site/index.html", assets)).toBe(false);
  });

  it("ignores any write that is not the page's own or one it loads when the page sits at the workspace root", () => {
    const assets = new Set(["otto.webp"]);
    expect(shouldReloadHtmlFilePreview({ paths: ["notes/todo.txt", "deep/er/file.md", "other.html"] }, "index.html", assets)).toBe(false);
    expect(shouldReloadHtmlFilePreview({ path: "otto.webp" }, "index.html", assets)).toBe(true);
    expect(shouldReloadHtmlFilePreview({ path: "index.html" }, "index.html", assets)).toBe(true);
  });

  it("ignores pathless watcher noise for whole-workspace URL previews", () => {
    expect(shouldReloadWorkspacePreview({ action: "fs_change", origin: "watcher" })).toBe(false);
    expect(shouldReloadWorkspacePreview({ path: "site/index.html", origin: "watcher" })).toBe(true);
    expect(shouldReloadWorkspacePreview({ action: "sync_all", origin: "sync" })).toBe(true);
  });
});
