/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import FileViewer from "@/components/workspace/FileViewer";

const gateway = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example.test",
  token: "test-token",
  signedUrl: vi.fn(async (url: string) => `${url}&sig=signed`),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
}));

afterEach(() => {
  cleanup();
  gateway.signedUrl.mockClear();
});

const WORKSPACE_ID = "image-workspace";
const assetUrl = "https://gateway.example.test/relative-image.png";

function renderFile(markdown: string) {
  const resolveAssetUrl = vi.fn(async (_path: string) => assetUrl);
  render(
    <FileViewer
      content={markdown}
      mimeType="text/markdown"
      fileName="report.md"
      mdLinkResolver={{ baseDir: "reports", onOpenPath: vi.fn(), resolveAssetUrl }}
    />,
  );
  return resolveAssetUrl;
}

async function expectSignedImage(alt: string, path: string) {
  const params = new URLSearchParams({ workspaceId: WORKSPACE_ID, path, sig: "signed" });
  const src = `${gateway.httpBaseUrl}/__jobs__/workspace-file?${params}`;
  await waitFor(() => expect(screen.getByRole("img", { name: alt })).toHaveAttribute("src", src));
}

describe("Markdown images in a file tab", () => {
  it.each([
    [`workspace://${WORKSPACE_ID}/avatars/crew%20portrait.webp`, "avatars/crew portrait.webp"],
    [`<workspace://${WORKSPACE_ID}/avatars/raw portrait.webp>`, "avatars/raw portrait.webp"],
  ])("signs the workspace image %s", async (source, path) => {
    const resolveAssetUrl = renderFile(`![Portrait](${source})`);

    await expectSignedImage("Portrait", path);
    expect(resolveAssetUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["img/chart.png", "reports/img/chart.png"],
    ["/img/chart.png", "img/chart.png"],
  ])("resolves %s using the file's workspace", async (source, path) => {
    const resolveAssetUrl = renderFile(`![Chart](${source})`);

    await waitFor(() => expect(screen.getByRole("img", { name: "Chart" })).toHaveAttribute("src", assetUrl));
    expect(resolveAssetUrl).toHaveBeenCalledWith(path);
    expect(gateway.signedUrl).not.toHaveBeenCalled();
  });

  it("shows a signed workspace image in the rich editor", async () => {
    render(<MarkdownEditor value={`![Chart](workspace://${WORKSPACE_ID}/charts/annual%20report.png)`} />);

    await expectSignedImage("Chart", "charts/annual report.png");
  });
});
