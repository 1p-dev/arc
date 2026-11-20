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

function pane(shown: { workspaceId: string; path: string } = target) {
  return <FilePreviewPane target={shown} mode="wide" onClose={() => {}} onOpenPath={() => {}} />;
}

async function emitPayload(payload: Record<string, unknown>): Promise<void> {
  await act(async () => {
    mocks.eventHandler?.({
      type: "workspace.files.updated",
      workspaceId: target.workspaceId,
      payload,
    });
    await vi.advanceTimersByTimeAsync(500);
  });
}

function emitFileUpdate(path: string): Promise<void> {
  return emitPayload({ paths: [path] });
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

  it("keeps the iframe on parent rerenders", async () => {
    const { rerender } = render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    rerender(pane());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);
  });

  // The page loads only otto.webp: a write to any other file cannot change it, so the frame stays (its scroll, its
  // scripts' state, no white flash) and nothing is downloaded again.
  it.each([
    ["a file in its folder that the page does not load", "arc/work/gallery/notes.txt"],
    ["a file in a subfolder of its folder", "arc/work/gallery/old/notes.txt"],
    ["a picture of the same name in a subfolder", "arc/work/gallery/old/otto.webp"],
    ["a file in a folder whose name starts the same", "arc/work/gallery-archive/otto.webp"],
    ["a file elsewhere in the workspace", "arc/other/todo.md"],
  ])("keeps the iframe, and downloads nothing, when %s changes", async (_what, path) => {
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    await emitFileUpdate(path);

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(mocks.signedUrl).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);
  });

  it("redraws the iframe when the page itself is written, even to the same text", async () => {
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    await emitFileUpdate(target.path);

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle("index.html")).not.toBe(originalFrame);
  });

  it.each([
    ["a truncated list of paths", { paths: ["arc/other/a.txt"], pathsTruncated: true }],
    ["a full sync", { action: "sync_all", origin: "sync" }],
  ])("redraws the iframe for %s, since anything may have changed", async (_what, payload) => {
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    await emitPayload(payload);

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle("index.html")).not.toBe(originalFrame);
  });

  // A page's agent often writes the page and several pictures in quick succession: the tab waits out the burst, then redraws once.
  it("waits 500 ms after the last of a burst of changes, then downloads and remounts once", async () => {
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");
    const emit = (path: string) =>
      mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: target.workspaceId, payload: { paths: [path] } });

    for (const path of [imagePath, target.path, imagePath]) {
      await act(async () => {
        emit(path);
        await vi.advanceTimersByTimeAsync(150);
      });
    }
    // 499 ms after the last event: nothing has redrawn.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(349);
    });
    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);

    // 500 ms after the last event.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle("index.html")).not.toBe(originalFrame);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
  });

  it("ignores a pathless watcher event", async () => {
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    await emitPayload({ action: "fs_change", origin: "watcher" });

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);
  });

  // For a page at the workspace root its folder is the whole workspace, so a folder rule reloaded it on every write.
  it("keeps a root-level page on a write anywhere else, and redraws it for the picture it loads", async () => {
    render(pane({ workspaceId: target.workspaceId, path: "index.html" }));
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");

    await emitFileUpdate("notes/todo.md");
    await emitFileUpdate("arc/work/gallery/otto.webp");
    await emitFileUpdate("readme.txt");

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle("index.html")).toBe(originalFrame);

    await emitFileUpdate("otto.webp");

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle("index.html")).not.toBe(originalFrame);
  });
});
