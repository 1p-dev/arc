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
      fireEvent.click(screen.getByRole("button", { name: "Hand back to agent" }));
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://gateway.example/v1/browser-login/token/hand-back",
      expect.objectContaining({ method: "POST", credentials: "same-origin" }),
    );
    expect(onClose).toHaveBeenCalledOnce();
  });
});
