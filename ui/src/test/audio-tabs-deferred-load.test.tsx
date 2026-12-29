/** @vitest-environment jsdom */
/**
 * Hidden audio tabs beside a chat wait until their first showing before
 * downloading and decoding their audio files, then stay mounted and playing
 * when the person switches to another tab.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handler = (value?: unknown) => void;

const players = vi.hoisted(
  () =>
    [] as Array<{
      url: string;
      path: string;
      destroyed: boolean;
      playing: boolean;
      emit: (event: string, value?: unknown) => void;
    }>,
);

const gatewayMock = vi.hoisted(() => ({
  httpBaseUrl: "https://gateway.example",
  token: "test-device-token", // secret-scan-ok
  status: "connected" as const,
  error: null,
  snapshot: null,
  serverInfo: null,
  features: null,
  signedUrl: vi.fn(async (url: string) => `${url}&sig=ok`),
  request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })),
  on: vi.fn(() => () => {}),
  onStatus: vi.fn(() => () => {}),
}));

vi.mock("wavesurfer.js", () => ({
  default: {
    create: ({ url }: { url: string }) => {
      const handlers = new Map<string, Set<Handler>>();
      const parsed = new URL(url, "https://gateway.example");
      const player = {
        url,
        path: parsed.searchParams.get("path") ?? url,
        destroyed: false,
        playing: false,
        emit: (event: string, value?: unknown) => {
          for (const handler of [...(handlers.get(event) ?? [])]) handler(value);
        },
      };
      players.push(player);
      return {
        on: (event: string, handler: Handler) => {
          const set = handlers.get(event) ?? new Set<Handler>();
          set.add(handler);
          handlers.set(event, set);
          return () => set.delete(handler);
        },
        destroy: () => {
          player.destroyed = true;
          player.playing = false;
        },
        playPause: () => {
          player.playing = !player.playing;
          player.emit(player.playing ? "play" : "pause");
        },
        setVolume: () => {},
        setMuted: () => {},
        setPlaybackRate: () => {},
        getDuration: () => 45,
        getCurrentTime: () => 0,
        getMediaElement: () => document.createElement("audio"),
        isPlaying: () => player.playing,
      };
    },
  },
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => gatewayMock }));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => ({ downloadNamedWorkspaceFile: vi.fn() }) }));
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/ClipboardContext", () => ({ useClipboard: () => ({ setClipboard: vi.fn() }) }));
vi.mock("@/components/right-panel/FlowdownPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/UrlPreviewPane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ForgePane", () => ({ default: () => null }));
vi.mock("@/components/right-panel/ProviderApprovalPane", () => ({ default: () => null }));
vi.mock("@/components/workspace/WorkspaceExplorer", () => ({ default: () => null }));
vi.mock("@/components/RowActionsMenu", () => ({ RowActionsDropdown: () => null }));
vi.mock("@/components/sharing/useFileTabSharing", () => ({ useFileTabSharing: () => null }));
vi.mock("@/components/right-panel/useFileExportActions", () => ({ useFileExportActions: () => [] }));
vi.mock("@/components/right-panel/preview-pill-position", () => ({
  usePillPosition: () => [{ bottom: 12, right: 12 }, vi.fn()],
  savePillPos: vi.fn(),
}));

import PanelHost from "@/components/panels/PanelHost";
import type { PanelsApi } from "@/components/panels/usePanels";
import type { PanelsState, PanelTab } from "@/components/panels/types";

function audioTab(id: string, name: string): PanelTab {
  return {
    id,
    kind: "file",
    title: name,
    source: { workspaceId: "ws-audio", path: `audio/${name}` },
    openedBy: "agent",
    openedAt: 1,
  };
}

function makePanels(state: PanelsState): PanelsApi {
  return {
    state,
    loaded: true,
    activeTab: state.tabs.find((t) => t.id === state.activeTabId) ?? null,
    open: vi.fn(async () => ({ ok: true })),
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
    fileSaved: vi.fn(),
  };
}

// AudioPlayer is lazy-loaded by FileViewer; its cold dynamic import can take well over
// Testing Library's 1 s default on a loaded runner.
const LAZY_VIEWER_TIMEOUT_MS = 15_000;

async function drainMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function waitForAudioTabLoad(tabId: string, expectedPath: string) {
  const pane = document.querySelector(`[data-panel-tab="${tabId}"]`) as HTMLElement | null;
  expect(pane).not.toBeNull();
  await waitFor(
    () => {
      expect(players.some((p) => p.path === expectedPath)).toBe(true);
      expect(pane?.querySelector("button.rounded-full.bg-primary")).not.toBeNull();
    },
    { timeout: LAZY_VIEWER_TIMEOUT_MS },
  );
  // Drain any trailing microtasks/effects so a buggy hidden tab would have settled before the exact assertions.
  await drainMicrotasks();
  return pane as HTMLElement;
}

beforeEach(() => {
  players.length = 0;
  gatewayMock.signedUrl.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("hidden audio tabs beside a chat", () => {
  it("loads only the shown audio tab on open, loads each hidden tab on first show, and keeps playing audio alive when switching away", async () => {
    const tabs = [
      audioTab("t1", "clip-1.wav"),
      audioTab("t2", "clip-2.wav"),
      audioTab("t3", "clip-3.wav"),
    ];

    const view = render(<PanelHost panels={makePanels({ tabs, activeTabId: "t3", rev: 1 })} />);
    const t3Pane = await waitForAudioTabLoad("t3", "audio/clip-3.wav");

    // Only the active tab (t3) loads its audio on chat open; hidden tabs sign and mount nothing.
    expect(players.map((p) => p.path)).toEqual(["audio/clip-3.wav"]);
    expect(gatewayMock.signedUrl).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-panel-tab="t1"] button.rounded-full.bg-primary')).toBeNull();
    expect(document.querySelector('[data-panel-tab="t2"] button.rounded-full.bg-primary')).toBeNull();

    // Ready t3 and start playing it.
    act(() => players[0].emit("ready"));
    const t3Play = t3Pane.querySelector("button.rounded-full.bg-primary") as HTMLButtonElement;
    expect(t3Play).toBeEnabled();
    fireEvent.click(t3Play);
    expect(players[0].playing).toBe(true);

    // Switch to t2: t2 loads now, and t3 stays mounted and playing.
    view.rerender(<PanelHost panels={makePanels({ tabs, activeTabId: "t2", rev: 2 })} />);
    await waitForAudioTabLoad("t2", "audio/clip-2.wav");
    expect(players.map((p) => p.path)).toEqual(["audio/clip-3.wav", "audio/clip-2.wav"]);
    expect(gatewayMock.signedUrl).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[data-panel-tab="t1"] button.rounded-full.bg-primary')).toBeNull();
    expect(players[0].destroyed).toBe(false);
    expect(players[0].playing).toBe(true);

    // Switch back to t3: already loaded, no new player created.
    view.rerender(<PanelHost panels={makePanels({ tabs, activeTabId: "t3", rev: 3 })} />);
    await drainMicrotasks();
    expect(t3Pane).toHaveAttribute("aria-hidden", "false");
    expect(players.map((p) => p.path)).toEqual(["audio/clip-3.wav", "audio/clip-2.wav"]);
    expect(gatewayMock.signedUrl).toHaveBeenCalledTimes(2);
    expect(players[0].destroyed).toBe(false);
    expect(players[0].playing).toBe(true);

    // Switch to t1 (missing file): loads and reports failure only when shown.
    expect(screen.queryByRole("alert")).toBeNull();
    view.rerender(<PanelHost panels={makePanels({ tabs, activeTabId: "t1", rev: 4 })} />);
    await waitForAudioTabLoad("t1", "audio/clip-1.wav");
    expect(players.map((p) => p.path)).toEqual(["audio/clip-3.wav", "audio/clip-2.wav", "audio/clip-1.wav"]);
    expect(gatewayMock.signedUrl).toHaveBeenCalledTimes(3);
    act(() => players[2].emit("error", new Error("404")));
    expect(screen.getByRole("alert")).toHaveTextContent("The audio couldn't be loaded.");
  });
});
