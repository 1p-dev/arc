/** @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import { renderMarkdownForPrint, type PrintAssets } from "@/components/right-panel/markdown-print";

/**
 * Print and "Download as PDF" of a Markdown file draw a `workspace://` picture from the
 * signed link of the workspace file it names, as the preview does. The link can name
 * another workspace than the file's own, so it is signed by its own signer; a picture
 * that cannot be signed prints as its alt text.
 */

const OTHER = "ws-other";

function assetsWith(overrides: Partial<PrintAssets> = {}) {
  const resolveAssetUrl = vi.fn(async (path: string) => `https://gateway.example/own?path=${encodeURIComponent(path)}&sig=own`);
  const resolveWorkspaceFileUrl = vi.fn(
    async (workspaceId: string, path: string) =>
      `https://gateway.example/file?workspaceId=${workspaceId}&path=${encodeURIComponent(path)}&sig=named`,
  );
  const assets: PrintAssets = { baseDir: "docs", resolveAssetUrl, resolveWorkspaceFileUrl, ...overrides };
  return { assets, resolveAssetUrl, resolveWorkspaceFileUrl };
}

async function printed(markdown: string, assets: PrintAssets): Promise<Document> {
  return new DOMParser().parseFromString(await renderMarkdownForPrint(markdown, assets), "text/html");
}

describe("a workspace:// picture in the print view of a Markdown file", () => {
  it("is drawn from the signed link of the workspace file it names, its path decoded", async () => {
    const { assets, resolveAssetUrl, resolveWorkspaceFileUrl } = assetsWith();
    const doc = await printed(`![Otto](workspace://${OTHER}/arc/work/a%20b/otto.webp)`, assets);
    expect(doc.querySelector("img")?.getAttribute("src")).toBe(
      `https://gateway.example/file?workspaceId=${OTHER}&path=arc%2Fwork%2Fa%20b%2Fotto.webp&sig=named`,
    );
    expect(doc.querySelector("img")?.getAttribute("alt")).toBe("Otto");
    expect(resolveWorkspaceFileUrl).toHaveBeenCalledWith(OTHER, "arc/work/a b/otto.webp");
    expect(resolveAssetUrl).not.toHaveBeenCalled();
    // Nothing of the marking or of the raw link is left in the markup.
    expect(doc.body.innerHTML).not.toContain("workspace://");
    expect(doc.body.innerHTML).not.toContain("data-print");
  });

  it("is drawn from a raw link in angle brackets, spaces and all", async () => {
    const { assets, resolveWorkspaceFileUrl } = assetsWith();
    const doc = await printed(`![Otto](<workspace://${OTHER}/arc/raw name.webp>)`, assets);
    expect(resolveWorkspaceFileUrl).toHaveBeenCalledWith(OTHER, "arc/raw name.webp");
    expect(doc.querySelector("img")?.getAttribute("src")).toContain("sig=named");
  });

  it("prints its alt text when the link cannot be signed", async () => {
    const { assets } = assetsWith({ resolveWorkspaceFileUrl: async () => Promise.reject(new Error("no")) });
    const doc = await printed(`![Otto the cat](workspace://${OTHER}/arc/otto.webp)`, assets);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("Otto the cat");
  });

  it("prints its alt text when there is no signer, and never the file's own signer's link", async () => {
    const { assets, resolveAssetUrl } = assetsWith({ resolveWorkspaceFileUrl: undefined });
    const doc = await printed(`![Otto the cat](workspace://${OTHER}/arc/otto.webp)`, assets);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("Otto the cat");
    expect(resolveAssetUrl).not.toHaveBeenCalled();
  });

  it("prints its alt text when the link names a workspace and no file", async () => {
    const { assets, resolveWorkspaceFileUrl } = assetsWith();
    const doc = await printed(`![No file](workspace://${OTHER})`, assets);
    expect(doc.querySelector("img")).toBeNull();
    expect(doc.body.textContent).toContain("No file");
    expect(resolveWorkspaceFileUrl).not.toHaveBeenCalled();
  });

  // The print view reads a picture's address as the file tab does (one transform, lib/markdown-file-url.ts).
  it("draws a data:image/ picture as it is, as the file tab does, and signs nothing for it", async () => {
    const { assets, resolveAssetUrl, resolveWorkspaceFileUrl } = assetsWith();
    const doc = await printed("![inline](data:image/png;base64,AAAA)", assets);
    expect(doc.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAAA");
    expect(resolveAssetUrl).not.toHaveBeenCalled();
    expect(resolveWorkspaceFileUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["javascript:", "javascript:alert(1)"],
    ["vbscript:", "vbscript:msgbox(1)"],
    ["data:text/html", "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="],
  ])("carries no source for a %s picture", async (_scheme, address) => {
    const { assets } = assetsWith();
    const doc = await printed(`![trap](${address})`, assets);
    expect(doc.querySelector("img")?.getAttribute("src") ?? "").toBe("");
  });

  it("leaves a link to a workspace file as its text", async () => {
    const { assets } = assetsWith();
    const doc = await printed(`[the plan](workspace://${OTHER}/plan.md)`, assets);
    expect(doc.querySelector("a")).toBeNull();
    expect(doc.body.textContent).toContain("the plan");
  });
});

describe("a relative picture in the print view of a Markdown file", () => {
  it("is still drawn from the file's own signer, by its workspace path", async () => {
    const { assets, resolveAssetUrl, resolveWorkspaceFileUrl } = assetsWith();
    const doc = await printed("![chart](./img/chart.png)", assets);
    expect(resolveAssetUrl).toHaveBeenCalledWith("docs/img/chart.png");
    expect(resolveWorkspaceFileUrl).not.toHaveBeenCalled();
    expect(doc.querySelector("img")?.getAttribute("src")).toContain("sig=own");
  });
});
