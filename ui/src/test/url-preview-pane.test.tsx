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
