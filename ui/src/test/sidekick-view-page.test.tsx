/** @vitest-environment jsdom */

// The viewer window's own page: what it reads off its URL, which transport it
// uses for which kind, what it titles itself, and the two ways out in its quiet
// row (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "Previews").

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SidekickView from "@/pages/SidekickView";
import { buildSidekickViewerUrl } from "@/lib/sidekick-viewer";
import type { SidekickPreviewSource } from "@/lib/sidekick-preview";

const mocks = vi.hoisted(() => {
  const signedUrl = vi.fn<(url: string) => Promise<string>>();
  const downloadNamedWorkspaceFile = vi.fn();
  return {
    signedUrl,
    downloadNamedWorkspaceFile,
    gateway: {
      httpBaseUrl: "https://gateway.example",
      token: "device-token", // secret-scan-ok -- inert test fixture
      signedUrl,
    },
    jobsApi: { downloadNamedWorkspaceFile },
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({
  default: ({ url, onClose }: { url: string; onClose?: () => void }) => (
    <div data-testid="url-pane" data-url={url} data-closable={onClose ? "yes" : "no"} />
  ),
}));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({
    directUrl,
    mimeType,
    content,
    fileName,
  }: {
    directUrl?: string;
    mimeType: string;
    content: string;
    fileName?: string;
  }) => (
    <div
      data-testid="file-viewer"
      data-direct-url={directUrl ?? ""}
      data-mime-type={mimeType}
      data-content={content}
      data-file-name={fileName ?? ""}
    />
  ),
}));

/** Render the page at the URL the panel would have opened for this item, which
 *  is the only way it is ever reached. */
async function renderViewer(source: SidekickPreviewSource) {
  const url = buildSidekickViewerUrl(source)!;
  render(
    <MemoryRouter initialEntries={[url]}>
      <SidekickView />
    </MemoryRouter>,
  );
  // Let the signing / download promises settle before anything is asserted.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function viewer(): HTMLElement {
  return screen.getByTestId("file-viewer");
}

describe("SidekickView", () => {
  beforeEach(() => {
    mocks.signedUrl.mockImplementation(async (url) => `${url}&expires=1&sig=test`);
    mocks.downloadNamedWorkspaceFile.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("says so when its URL names no file, rather than opening a viewer onto nothing", async () => {
    render(
      <MemoryRouter initialEntries={["/sidekick/view?presentation=viewer"]}>
        <SidekickView />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId("file-viewer")).toBeNull();
    expect(screen.getByText("This window has no file to show.")).toBeTruthy();
  });

  it("titles the window from the name on its URL", async () => {
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "docs/contract.pdf" });
    expect(document.title).toBe("contract.pdf");
    expect(screen.getByText("contract.pdf")).toBeTruthy();
  });

  it("streams a PDF from a signed workspace-file URL and pulls no bytes", async () => {
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "docs/contract.pdf" });
    const directUrl = viewer().getAttribute("data-direct-url") ?? "";
    expect(directUrl).toContain("/__jobs__/workspace-file");
    expect(directUrl).toContain("workspaceId=ws-1");
    expect(directUrl).toContain("sig=test");
    expect(viewer().getAttribute("data-mime-type")).toBe("application/pdf");
    expect(mocks.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
  });

  it("asks for the converted PDF a deck is served as", async () => {
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "docs/deck.pptx" });
    expect(viewer().getAttribute("data-direct-url")).toContain("preview=pdf");
    expect(viewer().getAttribute("data-mime-type")).toBe("application/pdf");
  });

  it("downloads the bytes for a kind the viewers read rather than stream", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({
      contentBase64: btoa("# Notes"),
      mimeType: "text/markdown",
    });
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "notes/README.md" });
    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledWith("ws-1", "notes/README.md");
    expect(viewer().getAttribute("data-content")).toBe("# Notes");
    expect(viewer().getAttribute("data-direct-url")).toBe("");
  });

  it("shows a picture straight from the URL the chat already had", async () => {
    await renderViewer({ kind: "image", url: "https://cdn.example/cat.png", fileName: "cat.png" });
    expect(viewer().getAttribute("data-direct-url")).toBe("https://cdn.example/cat.png");
    expect(mocks.signedUrl).not.toHaveBeenCalled();
    expect(mocks.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
  });

  it("reports what went wrong rather than showing an empty viewer", async () => {
    mocks.downloadNamedWorkspaceFile.mockRejectedValue(new Error("File not found"));
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "notes/gone.md" });
    expect(screen.getByText("File not found")).toBeTruthy();
    expect(screen.queryByTestId("file-viewer")).toBeNull();
  });

  it("shows a page in the URL pane itself, with no pane to close and nothing to download", async () => {
    const url = "https://gateway.example/v1/browser-login/abc123/vnc.html?autoconnect=1";
    await renderViewer({ kind: "url", url });
    const pane = screen.getByTestId("url-pane");
    expect(pane.getAttribute("data-url")).toBe(url);
    expect(pane.getAttribute("data-closable")).toBe("no");
    expect(document.title).toBe("Browser");
    expect(screen.queryByLabelText("Download")).toBeNull();
    // Nothing is fetched or signed for a page: the pane loads it itself.
    expect(mocks.signedUrl).not.toHaveBeenCalled();
    expect(mocks.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
  });

  it("hands a page to the browser as it is, since it carries its own access", async () => {
    const url = "https://gateway.example/v1/browser-login/abc123/vnc.html";
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await renderViewer({ kind: "url", url });
    fireEvent.click(screen.getByLabelText("Open in browser"));
    expect(open).toHaveBeenCalledWith(url, "_blank");
    open.mockRestore();
  });

  it("hands the browser a signed URL, since that window carries no token", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "docs/contract.pdf" });
    fireEvent.click(screen.getByLabelText("Open in browser"));
    expect(open).toHaveBeenCalledTimes(1);
    const [url, target] = open.mock.calls[0];
    expect(String(url)).toContain("sig=test");
    expect(target).toBe("_blank");
    open.mockRestore();
  });

  it("downloads through an anchor, so the web view saves the file instead of navigating", async () => {
    // A viewer window has exactly one allowed route; pointing it at the file
    // would be a navigation off that route. An anchor onto a URL the gateway
    // answers with an attachment disposition is the web view's own download.
    const click = vi.fn();
    const created: HTMLAnchorElement[] = [];
    const realCreate = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tag: string) => {
      const node = realCreate(tag);
      if (tag === "a") {
        (node as HTMLAnchorElement).click = click;
        created.push(node as HTMLAnchorElement);
      }
      return node;
    });

    await renderViewer({ kind: "workspace", workspaceId: "ws-1", path: "docs/contract.pdf" });
    fireEvent.click(screen.getByLabelText("Download"));

    expect(click).toHaveBeenCalledTimes(1);
    const link = created[created.length - 1];
    expect(link.getAttribute("href")).toContain("download=1");
    expect(link.getAttribute("href")).toContain("sig=test");
    expect(link.getAttribute("download")).toBe("contract.pdf");
    // The download asks for the file itself, never the converted preview.
    expect(link.getAttribute("href")).not.toContain("preview=pdf");
    vi.mocked(document.createElement).mockRestore();
  });
});
