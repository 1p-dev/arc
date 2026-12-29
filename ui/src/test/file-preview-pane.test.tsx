/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";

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
    eventHandler: undefined as ((event: Record<string, unknown>) => void) | undefined,
    resolvers: [] as unknown[],
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
}));

vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => mocks.jobsApi,
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    mocks.eventHandler = handler;
  },
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ bottom: 12, right: 12 }, vi.fn()],
  savePillPos: vi.fn(),
}));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ directUrl, mimeType, mdLinkResolver }: { directUrl?: string; mimeType: string; mdLinkResolver?: unknown }) => {
    mocks.resolvers.push(mdLinkResolver);
    return <div data-testid="file-viewer" data-direct-url={directUrl ?? ""} data-mime-type={mimeType} />;
  },
}));

describe("FilePreviewPane", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.signedUrl.mockImplementation(async (url) => `${url}&expires=1&sig=test`);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.eventHandler = undefined;
    mocks.resolvers.length = 0;
  });

  async function renderDeck(): Promise<void> {
    render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "slides/deck.pptx" }}
        mode="wide"
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("keeps one link resolver while the tab hands it a new onOpenPath, so a Markdown file's pictures never remount", async () => {
    // The file tab's parent hands a new onOpenPath whenever the panels' state changes, which saving the scroll
    // position does as the reader scrolls. A new resolver rebuilt the preview's components: every picture remounted,
    // fetched a newly signed link and blinked.
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa("# Trip\n\n![windmill](img/windmill.jpg)\n"), mimeType: "text/markdown" });
    const first = vi.fn();
    const second = vi.fn();
    const pane = (onOpenPath: (path: string) => void) => (
      <FilePreviewPane target={{ workspaceId: "ws-1", path: "notes/trip.md" }} mode="wide" onClose={() => {}} onOpenPath={onOpenPath} />
    );
    const settle = () => act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
    const { rerender } = render(pane(first));
    await settle();
    rerender(pane(second));
    await settle();
    const seen = mocks.resolvers.filter(Boolean);
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen).size).toBe(1);
    // The one resolver still follows the latest onOpenPath.
    (seen[0] as { onOpenPath: (path: string) => void }).onOpenPath("notes/other.md");
    expect(second).toHaveBeenCalledWith("notes/other.md");
    expect(first).not.toHaveBeenCalled();
  });

  it("renders PowerPoint through the server-side PDF representation", async () => {
    await renderDeck();

    const unsigned = mocks.signedUrl.mock.calls[0]?.[0];
    expect(unsigned).toContain("workspaceId=ws-1");
    expect(unsigned).toContain("path=slides%2Fdeck.pptx");
    expect(unsigned).toContain("preview=pdf");
    expect(screen.getByTestId("file-viewer").getAttribute("data-mime-type")).toBe(
      "application/pdf",
    );
    expect(mocks.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
  });

  it("ignores pathless watcher events caused by ordinary agent turns", async () => {
    await renderDeck();
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);

    act(() => {
      mocks.eventHandler?.({
        type: "workspace.files.updated",
        workspaceId: "ws-1",
        payload: { action: "fs_change", origin: "watcher" },
      });
      vi.advanceTimersByTime(500);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
  });

  it("still refreshes when the selected deck itself changes", async () => {
    await renderDeck();

    act(() => {
      mocks.eventHandler?.({
        type: "workspace.files.updated",
        workspaceId: "ws-1",
        payload: { action: "fs_change", origin: "watcher", path: "slides/deck.pptx" },
      });
      vi.advanceTimersByTime(251);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.signedUrl).toHaveBeenCalledTimes(2);
  });

  it("offers Download on the pill, and it fetches the original file through a link signed for the deck", async () => {
    await renderDeck();
    const clicked: string[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.href);
      });

    await act(async () => {
      screen.getByRole("button", { name: "Download deck.pptx" }).click();
    });

    expect(clicked).toHaveLength(1);
    const url = new URL(clicked[0]);
    expect(url.searchParams.get("download")).toBe("1");
    expect(url.searchParams.get("filename")).toBe("deck.pptx");
    expect(url.searchParams.has("preview")).toBe(false);
    // The preview's signature covers `preview`, so the deck's link is signed afresh without it.
    const resigned = mocks.signedUrl.mock.calls.at(-1)?.[0] ?? "";
    expect(new URL(resigned).searchParams.has("preview")).toBe(false);
    expect(clicked[0]).toBe(new URL(`${resigned}&expires=1&sig=test`).href);
    click.mockRestore();
  });

  // A zip has no viewer, only the download card: its bytes (up to 1 GB) were pulled through the RPC just to draw
  // a Download button. It now gets a signed download link and nothing else.
  it("gives an archive a signed download link and never fetches its bytes", async () => {
    render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "exports/site.zip" }}
        mode="wide"
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.downloadNamedWorkspaceFile).not.toHaveBeenCalled();
    const unsigned = new URL(mocks.signedUrl.mock.calls[0]?.[0] ?? "");
    expect(unsigned.searchParams.get("path")).toBe("exports/site.zip");
    expect(unsigned.searchParams.has("preview")).toBe(false);
    const link = new URL(screen.getByTestId("file-viewer").getAttribute("data-direct-url") ?? "");
    expect(link.searchParams.get("sig")).toBe("test");
    expect(link.searchParams.get("download")).toBe("1");
    expect(link.searchParams.get("filename")).toBe("site.zip");
  });

  it("still reads a file with no viewer and no archive name by its bytes, since it may be text", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa("FROM node:22\n"), mimeType: "" });
    render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "build/Dockerfile" }}
        mode="wide"
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledWith("ws-1", "build/Dockerfile");
    expect(mocks.signedUrl).not.toHaveBeenCalled();
  });

  it("defers loading a hidden audio file until it is first shown, then keeps it loaded when switched away", async () => {
    const { rerender } = render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "audio/take-1.wav" }}
        mode="wide"
        visible={false}
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.signedUrl).not.toHaveBeenCalled();
    expect(screen.queryByTestId("file-viewer")).toBeNull();

    // First time shown: signs the URL and mounts the viewer.
    rerender(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "audio/take-1.wav" }}
        mode="wide"
        visible={true}
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
    const viewer = screen.getByTestId("file-viewer");
    expect(viewer.getAttribute("data-mime-type")).toBe("audio/wav");
    const firstUrl = viewer.getAttribute("data-direct-url");
    expect(firstUrl).toContain("take-1.wav");

    // Switching away keeps the viewer mounted with no reload; switching back does not refetch either.
    rerender(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "audio/take-1.wav" }}
        mode="wide"
        visible={false}
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByTestId("file-viewer").getAttribute("data-direct-url")).toBe(firstUrl);
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);

    rerender(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "audio/take-1.wav" }}
        mode="wide"
        visible={true}
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
  });

  it("leaves non-audio hidden tabs loading as before", async () => {
    render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "docs/report.pdf" }}
        mode="wide"
        visible={false}
        onClose={() => {}}
        onOpenPath={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("file-viewer").getAttribute("data-mime-type")).toBe("application/pdf");
  });
});
