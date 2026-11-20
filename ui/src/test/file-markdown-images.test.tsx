/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MarkdownEditor } from "@/components/MarkdownEditor";
import { MarkdownAssetsContext } from "@/components/markdown/assets-context";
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
    renderEditor(`![Chart](workspace://${WORKSPACE_ID}/charts/annual%20report.png)`);

    await expectSignedImage("Chart", "charts/annual report.png");
  });
});

/** The file tab's rich editor: the file's folder and signed links come from the context. */
function renderEditor(markdown: string) {
  return render(
    <MarkdownAssetsContext.Provider value={{ baseDir: "charts", resolveAssetUrl: vi.fn(async () => assetUrl) }}>
      <MarkdownEditor value={markdown} />
    </MarkdownAssetsContext.Provider>,
  );
}

/** Every address an element carries that the browser would follow or load. */
function addresses(root: ParentNode) {
  return [...root.querySelectorAll("[src],[href]")].flatMap((el) => [el.getAttribute("src"), el.getAttribute("href")]).filter((v): v is string => !!v);
}

const LOADABLE = /^(https?:|data:image\/)/i;
const INLINE_PICTURE = "data:image/png;base64,iVBORw0KGgo=";
const UNSAFE = [
  ["javascript:", "javascript:alert(1)"],
  ["vbscript:", "vbscript:msgbox(1)"],
  ["data:text/html", "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg=="],
] as const;

describe("Addresses a Markdown picture or link must never carry into the page", () => {
  it.each(UNSAFE)("keeps a %s picture out of the file tab", (_scheme, address) => {
    const { container } = render(
      <FileViewer
        content={`![Trap](${address})\n\n[Trap](${address})`}
        mimeType="text/markdown"
        fileName="report.md"
        mdLinkResolver={{ baseDir: "reports", onOpenPath: vi.fn(), resolveAssetUrl: vi.fn(async () => assetUrl) }}
      />,
    );

    expect(addresses(container).filter((address) => !LOADABLE.test(address))).toEqual([]);
    expect(container.querySelector("a")).toBeNull();
  });

  it.each(UNSAFE)("keeps a %s picture out of the editor", async (_scheme, address) => {
    const { container } = renderEditor(`![Trap](${address})\n\n[Trap](${address})`);

    expect(await screen.findByText(/Image: Trap/)).toBeInTheDocument();
    expect(addresses(container).filter((address) => !LOADABLE.test(address))).toEqual([]);
  });

  it("never hands a workspace:// link in a link's address to the browser, in the file tab or the editor", async () => {
    const link = `[Notes](workspace://${WORKSPACE_ID}/notes.md)`;
    const tab = render(
      <FileViewer
        content={link}
        mimeType="text/markdown"
        fileName="report.md"
        mdLinkResolver={{ baseDir: "reports", onOpenPath: vi.fn(), resolveAssetUrl: vi.fn(async () => assetUrl) }}
      />,
    );
    expect(addresses(tab.container).filter((address) => /^workspace:/i.test(address))).toEqual([]);
    tab.unmount();

    const editor = renderEditor(link);
    expect(await screen.findByText("Notes")).toBeInTheDocument();
    expect(addresses(editor.container).filter((address) => /^workspace:/i.test(address))).toEqual([]);
  });

  it("reads WORKSPACE:// as the chat does, in the file tab and the editor", async () => {
    const markdown = `![Portrait](WORKSPACE://${WORKSPACE_ID}/avatars/crew%20portrait.webp)`;
    const tab = render(
      <FileViewer
        content={markdown}
        mimeType="text/markdown"
        fileName="report.md"
        mdLinkResolver={{ baseDir: "reports", onOpenPath: vi.fn(), resolveAssetUrl: vi.fn(async () => assetUrl) }}
      />,
    );
    await expectSignedImage("Portrait", "avatars/crew portrait.webp");
    tab.unmount();

    renderEditor(markdown);
    await expectSignedImage("Portrait", "avatars/crew portrait.webp");
  });

  it("shows a data:image/ picture in the file tab and in the editor alike", async () => {
    const markdown = `![Dot](${INLINE_PICTURE})`;
    const tab = render(
      <FileViewer
        content={markdown}
        mimeType="text/markdown"
        fileName="report.md"
        mdLinkResolver={{ baseDir: "reports", onOpenPath: vi.fn(), resolveAssetUrl: vi.fn(async () => assetUrl) }}
      />,
    );
    expect(screen.getByRole("img", { name: "Dot" })).toHaveAttribute("src", INLINE_PICTURE);
    tab.unmount();

    renderEditor(markdown);
    await waitFor(() => expect(screen.getByRole("img", { name: "Dot" })).toHaveAttribute("src", INLINE_PICTURE));
  });
});
