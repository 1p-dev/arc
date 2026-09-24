/** @vitest-environment jsdom */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";

const mocks = vi.hoisted(() => {
  const signedUrl = vi.fn<(url: string) => Promise<string>>();
  const downloadNamedWorkspaceFile = vi.fn();
  const setPreviewDownload = vi.fn();
  return {
    setPreviewDownload,
    signedUrl,
    downloadNamedWorkspaceFile,
    gateway: {
      httpBaseUrl: "https://gateway.example",
      token: "device-token", // secret-scan-ok -- inert test fixture
      signedUrl,
    },
    jobsApi: { downloadNamedWorkspaceFile },
    eventHandler: undefined as ((event: Record<string, unknown>) => void) | undefined,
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
vi.mock("@/components/right-panel/RightPanelContext", () => ({
  useRightPanel: () => ({ openPreview: vi.fn(), setPreviewDownload: mocks.setPreviewDownload }),
}));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ bottom: 12, right: 12 }, vi.fn()],
  savePillPos: vi.fn(),
}));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/workspace/FileViewer", () => ({
  default: ({ directUrl, mimeType }: { directUrl?: string; mimeType: string }) => (
    <div data-testid="file-viewer" data-direct-url={directUrl ?? ""} data-mime-type={mimeType} />
  ),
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
  });

  async function renderDeck(): Promise<void> {
    render(
      <FilePreviewPane
        target={{ workspaceId: "ws-1", path: "slides/deck.pptx" }}
        mode="wide"
        onToggleMode={() => {}}
        onClose={() => {}}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
  }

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

  it("offers Download on the pill, and it fetches the original file", async () => {
    await renderDeck();
    const clicked: string[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.href);
      });

    screen.getByRole("button", { name: "Download deck.pptx" }).click();

    expect(clicked).toHaveLength(1);
    const url = new URL(clicked[0]);
    expect(url.searchParams.get("download")).toBe("1");
    expect(url.searchParams.get("filename")).toBe("deck.pptx");
    expect(url.searchParams.has("preview")).toBe(false);
    click.mockRestore();
  });

  it("registers the same download for the mobile tab bar, and clears it on close", async () => {
    await renderDeck();
    const registered = mocks.setPreviewDownload.mock.calls.at(-1)?.[0] as (() => void) | null;
    expect(typeof registered).toBe("function");
    const clicked: string[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        clicked.push(this.href);
      });

    registered?.();

    expect(clicked).toHaveLength(1);
    expect(new URL(clicked[0]).searchParams.get("download")).toBe("1");
    click.mockRestore();

    cleanup();
    expect(mocks.setPreviewDownload).toHaveBeenLastCalledWith(null);
  });
});
