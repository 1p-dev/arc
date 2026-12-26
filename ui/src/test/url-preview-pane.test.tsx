/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import UrlPreviewPane from "@/components/right-panel/UrlPreviewPane";
import { PanelControlsSlotProvider } from "@/components/panels/panel-controls-slot";

const mocks = vi.hoisted(() => ({
  eventHandler: undefined as ((event: Record<string, unknown>) => void) | undefined,
  api: { downloadNamedWorkspaceFile: vi.fn() },
}));

vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: (handler: (event: Record<string, unknown>) => void) => {
    mocks.eventHandler = handler;
  },
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ bottom: 12, right: 12 }, vi.fn()],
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

  it("lets a video player's frame send this site's origin as Referer, and nothing else does (YouTube Error 153)", () => {
    render(<UrlPreviewPane url="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" onClose={vi.fn()} />);
    const player = screen.getByTitle("URL Preview");
    expect(player.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(player.getAttribute("allow")).toContain("fullscreen");
    cleanup();
    render(<UrlPreviewPane url="https://example.com/" onClose={vi.fn()} />);
    expect(screen.getByTitle("URL Preview").getAttribute("referrerpolicy")).toBeNull();
  });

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

  const change = (path: string) =>
    act(() => {
      mocks.eventHandler?.({
        type: "workspace.files.updated",
        workspaceId: "ws-site",
        payload: { action: "fs_change", origin: "watcher", path },
      });
      vi.advanceTimersByTime(301);
    });

  it("reloads a hosted page when it or a file it loads changes, and for nothing else in its workspace or folder", async () => {
    // The last two lie outside the site, which serves only its own folder.
    const page =
      '<html><head><link rel="stylesheet" href="css/site.css"></head><body><img src="img/logo.png"><img src="../shared/logo.png"><script src="/root.js"></script></body></html>';
    mocks.api.downloadNamedWorkspaceFile.mockResolvedValue({ contentBase64: btoa(page), mimeType: "text/html" });
    render(<UrlPreviewPane url="https://content.example/__files__/site/" watchWorkspaceId="ws-site" watchPage="shop/index.html" watchFolder="shop" />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.api.downloadNamedWorkspaceFile).toHaveBeenCalledWith("ws-site", "shop/index.html");
    const frame = () => screen.getByTitle("URL Preview");

    const first = frame();
    for (const path of ["notes/today.md", "shop/orders.json", "shared/logo.png", "root.js", "shop/root.js"]) change(path);
    expect(frame()).toBe(first);

    for (const path of ["shop/index.html", "shop/css/site.css", "shop/img/logo.png"]) {
      const before = frame();
      change(path);
      expect(frame(), path).not.toBe(before);
    }
  });

  it("leaves a page alone whose file isn't known, whatever changes", () => {
    const originalFrame = renderSite();
    change("assets/site.css");
    expect(screen.getByTitle("URL Preview")).toBe(originalFrame);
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
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote#__player_one_preview=1"
        onClose={onClose}
      />,
    );
    const originalFrame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    const postMessage = vi.spyOn(originalFrame.contentWindow!, "postMessage");

    const handBackButton = screen.getByRole("button", {
      name: "Tell agent browser step is done",
    });
    expect(handBackButton).toHaveClass("bg-red-600");

    await act(async () => {
      fireEvent.click(handBackButton);
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://gateway.example/v1/browser-login/token/hand-back",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "player-one.browser.clipboard.v1",
        action: "view-only",
      },
      "https://gateway.example",
    );
    expect(screen.getByTitle("URL Preview")).toBe(originalFrame);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("View only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Take control of browser" })).toBeInTheDocument();
  });

  it("closes only when its browser-login capability is gone", async () => {
    const onClose = vi.fn();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("runtime restarting"))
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
    // Copy OUT is allowed while watching (#640): the viewer can lift a credential
    // off the page without taking control. Paste IN still needs control.
    expect(screen.getByRole("button", { name: "Copy from browser" })).toBeInTheDocument();
    expect(screen.getByText("View only")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Take control of browser" })).toBeInTheDocument();
    expect(screen.getByTitle("URL Preview")).toHaveAttribute(
      "allow",
      "clipboard-read; clipboard-write",
    );
  });

  it("requests control from the originating agent", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const requestUrl = String(input);
      if (requestUrl.endsWith("/status")) {
        return {
          status: 200,
          json: async () => ({
            active: true,
            viewOnly: true,
            canRequestControl: true,
            controlRequested: false,
            downloads: [],
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, requested: true, notified: true }),
      } as Response;
    });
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

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Take control of browser" }));
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://gateway.example/v1/browser-login/token/request-control",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
    expect(screen.getByRole("button", { name: "Take control of browser" })).toHaveTextContent(
      "Requested",
    );
  });

  it("upgrades the live viewer without remounting its iframe", async () => {
    let viewOnly = true;
    const fetchMock = vi.fn(async () => {
      return {
        status: 200,
        json: async () => ({
          active: !viewOnly,
          viewOnly,
          canRequestControl: viewOnly,
          controlRequested: false,
          downloads: [],
        }),
      } as Response;
    });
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
    const originalFrame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    const postMessage = vi.spyOn(originalFrame.contentWindow!, "postMessage");

    viewOnly = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(screen.getByTitle("URL Preview")).toBe(originalFrame);
    expect(postMessage).toHaveBeenCalledWith(
      {
        channel: "player-one.browser.clipboard.v1",
        action: "refresh-control",
      },
      "https://gateway.example",
    );
    expect(
      screen.getByRole("button", { name: "Tell agent browser step is done" }),
    ).toBeInTheDocument();
  });

  it("zooms the controls when a view-only browser is clicked", () => {
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );
    const shield = screen.getByTestId("view-only-browser-shield");
    expect(shield).toHaveClass("cursor-not-allowed");
    fireEvent.pointerDown(shield);

    expect(screen.getByTestId("preview-controls")).toHaveClass("zoom-in-95");
  });

  it("zooms the controls on the tab band too when a view-only browser is clicked (private-repo/1p/plans/panels/)", () => {
    // In a tab the controls sit on the band, not on the floating pill; the bounce must follow them there.
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    render(
      <PanelControlsSlotProvider slot={slot}>
        <UrlPreviewPane url="https://gateway.example/v1/browser-login/token/?mode=observe" onClose={() => {}} />
      </PanelControlsSlotProvider>,
    );
    const controls = () => slot.querySelector('[data-testid="preview-controls"]');
    expect(controls()).not.toBeNull();
    expect(controls()).not.toHaveClass("zoom-in-95");
    fireEvent.pointerDown(screen.getByTestId("view-only-browser-shield"));
    expect(controls()).toHaveClass("zoom-in-95");
    slot.remove();
  });

  it("lets the operator save completed remote-browser downloads to this device", async () => {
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
    expect(screen.getByTitle("URL Preview").getAttribute("sandbox")).toContain("allow-downloads");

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
        channel: "player-one.browser.clipboard.v1",
        action: "paste",
        text: "text from this computer",
      },
      "https://gateway.example",
    );
    expect(screen.queryByText("Pasted")).not.toBeInTheDocument();

    const pastedEvent = new MessageEvent("message", {
      data: {
        channel: "player-one.browser.clipboard.v1",
        action: "pasted",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(pastedEvent, "source", { value: frame.contentWindow });
    act(() => window.dispatchEvent(pastedEvent));

    expect(screen.getByText("Pasted")).toBeInTheDocument();
  });

  it("lets a view-only viewer copy out of the embedded browser (#640)", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: vi.fn(), writeText } });
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    fireEvent.load(frame);
    const clipboardEvent = new MessageEvent("message", {
      data: {
        channel: "player-one.browser.clipboard.v1",
        action: "remote-text",
        text: "wp-application-password",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(clipboardEvent, "source", { value: frame.contentWindow });
    act(() => window.dispatchEvent(clipboardEvent));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy from browser" }));
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("wp-application-password");
    expect(screen.getByText("Copied")).toBeInTheDocument();
  });

  it("copies from the remote browser on Ctrl+C while watching (#640)", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: vi.fn(), writeText } });
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);

    // The view-only shield keeps focus out of the viewer, so the shortcut only
    // ever reaches this page -- it has to ask the bridge to run the copy.
    fireEvent.keyDown(window, { code: "KeyC", ctrlKey: true });
    expect(postMessage).toHaveBeenCalledWith(
      { channel: "player-one.browser.clipboard.v1", action: "copy" },
      "https://gateway.example",
    );

    const result = new MessageEvent("message", {
      data: {
        channel: "player-one.browser.clipboard.v1",
        action: "copy-result",
        text: "wp-application-password",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(result, "source", { value: frame.contentWindow });
    await act(async () => {
      window.dispatchEvent(result);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("wp-application-password");
    expect(screen.getByText("Copied")).toBeInTheDocument();
  });

  it("leaves Ctrl+C alone when something on the page is selected (inversion)", () => {
    vi.stubGlobal("navigator", {
      ...navigator,
      clipboard: { readText: vi.fn(), writeText: vi.fn() },
    });
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    const postMessage = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    postMessage.mockClear();
    vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "text the person selected in the chat",
    } as unknown as Selection);

    fireEvent.keyDown(window, { code: "KeyC", ctrlKey: true });

    expect(postMessage).not.toHaveBeenCalledWith(
      { channel: "player-one.browser.clipboard.v1", action: "copy" },
      "https://gateway.example",
    );
  });

  it("keeps paste into the browser behind control, and says so (#640)", () => {
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/?mode=observe"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    fireEvent.load(frame);
    // The inversion of the copy case: paste has no button here at all...
    expect(screen.queryByRole("button", { name: "Paste into browser" })).not.toBeInTheDocument();
    // ...and the shortcut inside the viewer is answered with a reason.
    const needsControl = new MessageEvent("message", {
      data: {
        channel: "player-one.browser.clipboard.v1",
        action: "clipboard-needs-control",
        intent: "paste",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(needsControl, "source", { value: frame.contentWindow });
    act(() => window.dispatchEvent(needsControl));

    expect(screen.getByText("Take control to paste into the browser")).toBeInTheDocument();
  });

  it("surfaces a blocked clipboard write rather than swallowing it (#640)", () => {
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    fireEvent.load(frame);
    const blocked = new MessageEvent("message", {
      data: {
        channel: "player-one.browser.clipboard.v1",
        action: "clipboard-blocked",
        intent: "copy",
      },
      origin: "https://gateway.example",
    });
    Object.defineProperty(blocked, "source", { value: frame.contentWindow });
    act(() => window.dispatchEvent(blocked));

    expect(screen.getByText("This browser blocked clipboard access")).toBeInTheDocument();
  });

  it("still gives the ordinary empty-clipboard refusal, not a control notice (inversion)", async () => {
    render(
      <UrlPreviewPane
        url="https://gateway.example/v1/browser-login/token/vnc.html?resize=remote"
        onClose={() => {}}
      />,
    );
    const frame = screen.getByTitle("URL Preview") as HTMLIFrameElement;
    fireEvent.load(frame);
    // Control is held: the copy button exists and its empty-clipboard refusal is
    // the ordinary one, never the take-control notice.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy from browser" }));
      await Promise.resolve();
    });
    expect(screen.getByText("Copy text in the remote browser first")).toBeInTheDocument();
    expect(
      screen.queryByText("Take control to copy from the browser"),
    ).not.toBeInTheDocument();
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
        channel: "player-one.browser.clipboard.v1",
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
