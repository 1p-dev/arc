import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";

type FileUpdate = Pick<OrchestrationEvent, "type" | "workspaceId" | "payload">;

const mocks = vi.hoisted(() => {
  const signedUrl = vi.fn(async (url: string) => `${url}&expires=1&sig=test`);
  const downloadNamedWorkspaceFile = vi.fn();
  return {
    signedUrl,
    downloadNamedWorkspaceFile,
    gateway: { httpBaseUrl: "https://gateway.example", token: "device-token", signedUrl }, // secret-scan-ok -- inert test fixture
    jobsApi: { downloadNamedWorkspaceFile },
    eventHandler: undefined as ((event: FileUpdate) => void) | undefined,
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => mocks.gateway }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.jobsApi }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: FileUpdate) => void) => {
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

const target = { workspaceId: "ws-1", path: "arc/work/gallery/index.html" };
const imagePath = "arc/work/gallery/otto.webp";

function pane() {
  return <FilePreviewPane target={target} mode="wide" onClose={() => {}} onOpenPath={() => {}} />;
}

async function emitFileUpdate(path: string): Promise<void> {
  await act(async () => {
    mocks.eventHandler?.({
      type: "workspace.files.updated",
      workspaceId: target.workspaceId,
      payload: { paths: [path] },
    });
    await vi.advanceTimersByTimeAsync(500);
  });
}

describe("HTML file tab refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({
      contentBase64: btoa('<img src="otto.webp" alt="Otto">'),
      mimeType: "text/html",
    });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.eventHandler = undefined;
  });

  it("redraws the iframe when a sibling image changes and the HTML stays identical", async () => {
    await act(async () => {
      render(pane());
    });
    const originalFrame = screen.getByTitle("index.html");
    const originalPage = originalFrame.getAttribute("srcdoc");
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
    const [[assetUrl]] = mocks.signedUrl.mock.calls;
    expect(new URL(assetUrl).searchParams.get("path")).toBe(imagePath);
    expect(originalPage).toContain("sig=test");

    await emitFileUpdate(imagePath);

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(mocks.signedUrl).toHaveBeenNthCalledWith(2, assetUrl);
    const refreshedFrame = screen.getByTitle("index.html");
    expect(refreshedFrame).not.toBe(originalFrame);
    expect(refreshedFrame.getAttribute("srcdoc")).toBe(originalPage);
  });

  it("keeps the iframe on parent rerenders and file changes outside the folder", async () => {
    const { rerender } = render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    rerender(pane());
    await emitFileUpdate("arc/work/gallery-archive/otto.webp");

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);
  });
});
