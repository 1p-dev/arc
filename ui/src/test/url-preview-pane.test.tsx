/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UrlPreviewPane from "@/components/right-panel/UrlPreviewPane";

const mocks = vi.hoisted(() => ({
  eventHandler: undefined as ((event: Record<string, unknown>) => void) | undefined,
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    mocks.eventHandler = handler;
  },
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ top: 12, right: 12 }, vi.fn()],
  savePillPos: vi.fn(),
}));

describe("UrlPreviewPane", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.eventHandler = undefined;
  });

  function renderSite(): HTMLIFrameElement {
    render(
      <UrlPreviewPane
        url="https://gateway.example/__files__/site/"
        watchWorkspaceId="ws-site"
        onClose={() => {}}
      />,
    );
    return screen.getByTitle("URL Preview") as HTMLIFrameElement;
  }

  it("does not reload a hosted site for pathless agent-turn noise", () => {
    const originalFrame = renderSite();

    act(() => {
      mocks.eventHandler?.({
        type: "workspace.files.updated",
        workspaceId: "ws-site",
        payload: { action: "fs_change", origin: "watcher" },
      });
      vi.advanceTimersByTime(500);
    });

    expect(screen.getByTitle("URL Preview")).toBe(originalFrame);
  });

  it("reloads a hosted site when any watched workspace file changes", () => {
    const originalFrame = renderSite();

    act(() => {
      mocks.eventHandler?.({
        type: "workspace.files.updated",
        workspaceId: "ws-site",
        payload: { action: "fs_change", origin: "watcher", path: "assets/site.css" },
      });
      vi.advanceTimersByTime(301);
    });

    expect(screen.getByTitle("URL Preview")).not.toBe(originalFrame);
  });

  it("remounts immediately when the same URL is explicitly reopened", () => {
    const view = render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/"
        refreshNonce={1}
        onClose={() => {}}
      />,
    );
    const originalFrame = screen.getByTitle("URL Preview");

    view.rerender(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/"
        refreshNonce={2}
        onClose={() => {}}
      />,
    );

    expect(screen.getByTitle("URL Preview")).not.toBe(originalFrame);
  });

  it("hands a browser-login preview back through its capability URL", async () => {
    const onClose = vi.fn();
    const fetchMock = vi.fn(async () => ({ ok: true }) as Response);
    vi.stubGlobal("fetch", fetchMock);
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote#__easy_preview=1"
        onClose={onClose}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Tell agent browser step is done" }));
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://gateway.example/v1/browser-login/token/hand-back",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes only when its browser-login capability is gone", async () => {
    const onClose = vi.fn();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("gateway restarting"))
      .mockResolvedValueOnce({ status: 503 } as Response)
      .mockResolvedValueOnce({ status: 410 } as Response);
    vi.stubGlobal("fetch", fetchMock);
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote"
        onClose={onClose}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "https://gateway.example/v1/browser-login/token/status",
      expect.objectContaining({ method: "GET", cache: "no-store" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not let an old capability response close a replacement preview", async () => {
    let resolveOldStatus: ((response: Response) => void) | undefined;
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveOldStatus = resolve;
          }),
      )
      .mockResolvedValue({ status: 200 } as Response);
    vi.stubGlobal("fetch", fetchMock);
    const onClose = vi.fn();
    const view = render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/old-token/vnc.html"
        onClose={onClose}
      />,
    );

    view.rerender(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/new-token/vnc.html"
        onClose={onClose}
      />,
    );
    await act(async () => {
      resolveOldStatus?.({ status: 410 } as Response);
      await Promise.resolve();
    });

    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps observer previews view-only while automation continues", () => {
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Tell agent browser step is done" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Paste into browser" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy from browser" })).not.toBeInTheDocument();
  });

  it("lets the operator save completed remote-browser downloads to this device", async () => {
    const automaticallySaved: string[] = [];
    const captureAutomaticSave = (event: MouseEvent) => {
      if (event.target instanceof HTMLAnchorElement) {
        event.preventDefault();
        automaticallySaved.push(event.target.href);
      }
    };
    document.addEventListener("click", captureAutomaticSave, true);
    const fetchMock = vi.fn(async () => ({
      status: 200,
      json: async () => ({
        active: true,
        downloads: [
          {
            name: "quarterly report.csv",
            size: 19,
            modifiedAt: "2026-07-28T10:00:00.000Z",
            url: "/v1/browser-login/token/downloads/quarterly%20report.csv",
          },
          {
            name: "wrong-origin.txt",
            size: 10,
            modifiedAt: "2026-07-28T10:00:00.000Z",
            url: "https://untrusted.example/wrong-origin.txt",
          },
        ],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(automaticallySaved).toEqual([
      "https://gateway.example/v1/browser-login/token/downloads/quarterly%20report.csv",
    ]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(automaticallySaved).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "1 downloaded file" }));
    expect(screen.getByText("Save 1")).toBeInTheDocument();

    const download = screen.getByRole("link", {
      name: "Save quarterly report.csv to this device",
    });
    expect(download).toHaveAttribute(
      "href",
      "https://gateway.example/v1/browser-login/token/downloads/quarterly%20report.csv",
    );
    expect(download).toHaveAttribute("download", "quarterly report.csv");
    expect(screen.getByText("19 B")).toBeInTheDocument();
    document.removeEventListener("click", captureAutomaticSave, true);
  });

  it("pastes local clipboard text into a browser-login preview", async () => {
    const readText = vi.fn(async () => "text from this computer");
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { readText, writeText: vi.fn() },
    });
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    expect(frame).toHaveAttribute("allow", "clipboard-read; clipboard-write");
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Paste into browser" }));
      await Promise.resolve();
    });

    expect(readText).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "easy.browser.clipboard.v1",
        action: "paste",
        text: "text from this computer",
      },
      "https://gateway.example",
    );
    expect(screen.getByText("Pasted")).toBeInTheDocument();
  });

  it("copies remote browser clipboard text to the local clipboard", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { readText: vi.fn(), writeText },
    });
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    fireEvent.load(frame);
    const clipboardEvent = new MessageEvent("message", {
      data: {
        channel: "easy.browser.clipboard.v1",
        action: "remote-text",
        text: "text from remote Chrome",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(clipboardEvent, "source", { value: frame.contentWindow });
    act(() => window.dispatchEvent(clipboardEvent));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy from browser" }));
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("text from remote Chrome");
    expect(screen.getByText("Copied")).toBeInTheDocument();
  });
});
