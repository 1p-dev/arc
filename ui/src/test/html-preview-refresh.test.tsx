import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";
import FilePreviewPane from "@/components/right-panel/FilePreviewPane";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";

type FileUpdate = Pick<OrchestrationEvent, "type" | "workspaceId" | "payload">;

const mocks = vi.hoisted(() => {
  const signedUrl = vi.fn(async (url: string) => `${url}&expires=1&sig=test`);
  const downloadNamedWorkspaceFile = vi.fn();
  const uploadNamedWorkspaceFile = vi.fn();
  return {
    signedUrl,
    downloadNamedWorkspaceFile,
    uploadNamedWorkspaceFile,
    gateway: { httpBaseUrl: "https://gateway.example", token: "device-token", signedUrl }, // secret-scan-ok -- inert test fixture
    jobsApi: { downloadNamedWorkspaceFile, uploadNamedWorkspaceFile },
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

  it("says when the page has scripts the tab does not run, and leaves the frame's sandbox as it is", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa("<script>go()</script>"), mimeType: "text/html" });
    render(pane());
    await act(async () => {});
    expect(screen.getByRole("note").textContent).toBe(
      "Some of this page's scripts don't run here, so parts of it may be missing. To use the whole page, ask your agent to host it.",
    );
    expect(screen.getByTitle("index.html").getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("keeps that line closed once it is closed, through a redraw, until the tab is opened again", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa("<script>go()</script>"), mimeType: "text/html" });
    const { unmount } = render(pane());
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Hide this notice" }));
    expect(screen.queryByRole("note")).toBeNull();
    await emitFileUpdate(target.path);
    expect(screen.queryByRole("note")).toBeNull();

    unmount();
    render(pane());
    await act(async () => {});
    expect(screen.getByRole("note")).toBeTruthy();
  });

  it("says nothing about scripts on a page without any", async () => {
    render(pane());
    await act(async () => {});
    expect(screen.queryByRole("note")).toBeNull();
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

  // The page names its picture with a cache-busting query, as pages do: the file is otto.webp, and a change to it redraws.
  it("redraws a page whose picture carries a ?v=2 query when that picture changes, and signs the file without it", async () => {
    mocks.downloadNamedWorkspaceFile.mockResolvedValue({
      contentBase64: btoa('<img src="otto.webp?v=2" alt="Otto">'),
      mimeType: "text/html",
    });
    render(pane());
    await act(async () => {});
    const originalFrame = screen.getByTitle("index.html");
    expect(new URL(mocks.signedUrl.mock.calls[0][0]).searchParams.get("path")).toBe(imagePath);

    await emitFileUpdate(imagePath);

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
    expect(screen.getByTitle("index.html")).not.toBe(originalFrame);
  });

  // One pane serves every file the Files tab steps through, so a redraw waiting for one file must not fire on the next.
  it("drops a redraw queued for one file when the pane shows another", async () => {
    const { rerender } = render(pane());
    await act(async () => {});
    await act(async () => {
      mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: target.workspaceId, payload: { paths: [imagePath] } });
      await vi.advanceTimersByTimeAsync(100);
    });

    rerender(pane({ workspaceId: target.workspaceId, path: "arc/work/other/page.html" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // The first page's download and the second's, and none for a change the second page never had.
    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(2);
  });

  it("holds no redraw timer once the pane is gone", async () => {
    const { unmount } = render(pane());
    await act(async () => {});
    const idle = vi.getTimerCount();
    act(() => {
      mocks.eventHandler?.({ type: "workspace.files.updated", workspaceId: target.workspaceId, payload: { paths: [imagePath] } });
    });
    expect(vi.getTimerCount()).toBe(idle + 1);

    unmount();

    expect(vi.getTimerCount()).toBeLessThanOrEqual(idle);
  });
});

// While the draft runs in the frame the pane ignores a changed picture (the person is editing); saving then leaves the
// frame on the text it already ran, so the picture that changed meanwhile has to redraw with the save.
describe("an HTML file tab left after editing", () => {
  const PAGE = '<img src="otto.webp" alt="Otto">';

  function renderInBand() {
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    render(<PanelControlsSlotProvider slot={slot}>{pane()}</PanelControlsSlotProvider>);
    return within(slot);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    let disk = PAGE;
    mocks.downloadNamedWorkspaceFile.mockImplementation(async () => ({ contentBase64: btoa(disk), mimeType: "text/html" }));
    mocks.uploadNamedWorkspaceFile.mockImplementation(async (_workspaceId: string, _path: string, base64: string) => {
      disk = atob(base64);
    });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
    vi.useRealTimers();
    vi.clearAllMocks();
    mocks.eventHandler = undefined;
  });

  it("redraws the page when the draft is saved after a picture it loads changed meanwhile", async () => {
    const band = renderInBand();
    await act(async () => {});
    fireEvent.click(band.getByRole("button", { name: "Source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: `${PAGE}<p>Edited</p>` } });
    fireEvent.click(band.getByRole("button", { name: "View" }));
    await act(async () => {});
    const running = screen.getByTitle("index.html");

    await emitFileUpdate(imagePath);
    expect(screen.getByTitle("index.html")).toBe(running);

    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: /^Save/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.getByTitle("index.html")).not.toBe(running);
  });

  it("redraws the page when the editor is left after Ctrl+S, for a picture that changed since", async () => {
    const band = renderInBand();
    await act(async () => {});
    fireEvent.click(band.getByRole("button", { name: "Source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: `${PAGE}<p>Edited</p>` } });
    fireEvent.click(band.getByRole("button", { name: "View" }));
    await act(async () => {});
    // Ctrl+S saves and keeps the editor open, the page still running in its frame on the text it saved.
    await act(async () => {
      fireEvent.keyDown(screen.getByTitle("index.html"), { key: "s", ctrlKey: true });
    });
    const running = screen.getByTitle("index.html");
    await emitFileUpdate(imagePath);

    fireEvent.click(band.getByRole("button", { name: "View" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(screen.getByTitle("index.html")).not.toBe(running);
  });

  it("does not redraw on leaving when only the page itself was written meanwhile", async () => {
    const band = renderInBand();
    await act(async () => {});
    fireEvent.click(band.getByRole("button", { name: "Source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: `${PAGE}<p>Edited</p>` } });
    fireEvent.click(band.getByRole("button", { name: "View" }));
    await act(async () => {});

    await emitFileUpdate(target.path);
    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: /^Save/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    const saved = screen.getByTitle("index.html");
    const downloads = mocks.downloadNamedWorkspaceFile.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });

    expect(mocks.downloadNamedWorkspaceFile).toHaveBeenCalledTimes(downloads);
    expect(screen.getByTitle("index.html")).toBe(saved);
  });

  it("keeps the frame when a CR LF page is saved from View: it already runs the text that was saved", async () => {
    await mocks.uploadNamedWorkspaceFile(target.workspaceId, target.path, btoa(`${PAGE}\r\n<p>One</p>\r\n`));
    const band = renderInBand();
    await act(async () => {});
    fireEvent.click(band.getByRole("button", { name: "Source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: `${PAGE}\n<p>Two</p>\n` } });
    fireEvent.click(band.getByRole("button", { name: "View" }));
    await act(async () => {});
    const running = screen.getByTitle("index.html");
    const page = running.getAttribute("srcdoc");

    await act(async () => {
      fireEvent.click(band.getByRole("button", { name: /^Save/ }));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });

    expect(mocks.uploadNamedWorkspaceFile).toHaveBeenLastCalledWith(target.workspaceId, target.path, btoa(`${PAGE}\r\n<p>Two</p>\r\n`));
    expect(screen.getByTitle("index.html")).toBe(running);
    expect(running.getAttribute("srcdoc")).toBe(page);
  });
});
