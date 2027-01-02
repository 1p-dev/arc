/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationEvent } from "@/gateway/orchestrationEvents";
import type { ResponseFrame } from "@/gateway/types";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const WS_ID = "ws-project-default";
const CHAT = "agent:main:chat-1";
const NOTICE_WORDS = "A newer version is ready. Save your work before you reload.";

const gw = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));

type FakePort = { postMessage: ReturnType<typeof vi.fn>; onmessage: null | ((event: { data: unknown }) => void); close: () => void };
const newPort = (): FakePort => ({ postMessage: vi.fn(), onmessage: null, close: () => {} });
const frame = vi.hoisted(() => ({ port: null as unknown as FakePort, mounts: 0, mintCount: 0, diskRev: "rev-1" }));
const events = vi.hoisted(() => ({ handlers: new Set<(event: OrchestrationEvent) => void>() }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/orchestrationEvents", () => ({
  getOrchestrationEventStream: () => ({
    subscribe: (handler: (event: OrchestrationEvent) => void) => {
      events.handlers.add(handler);
      return () => {
        events.handlers.delete(handler);
      };
    },
  }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/PresentationContext", () => ({ usePresentation: () => ({ desktop: false }) }));
vi.mock("@/components/apps/useAppProject", () => ({
  useAppProject: () => ({ status: "ready", projectId: PROJECT_ID }),
  appOwnProject: (projectId: string | null) =>
    projectId ? { status: "ready", projectId } : { status: "refused", message: "No project." },
}));
vi.mock("@/components/apps/useOpenAppInPanel", () => ({ useOpenAppInPanel: () => vi.fn(async () => true) }));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ ready: true, scopeProjectId: PROJECT_ID, lastProjectId: PROJECT_ID }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ src, title, onPort }: { src: string; title: string; onPort: (port: unknown) => void }) => {
    useEffect(() => {
      frame.mounts += 1;
    }, []);
    useEffect(() => onPort(frame.port), [onPort]);
    return <iframe data-testid="app-frame" data-src={src} title={title} />;
  },
}));

import PanelHost from "./PanelHost";
import { AppTabBody } from "./AppTabBody";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });

function emitFiles(workspaceId: string, payload: Record<string, unknown>) {
  const event = {
    seq: 1,
    type: "workspace.files.updated",
    scopeKey: workspaceId,
    entityType: "workspace",
    entityId: workspaceId,
    createdAt: new Date().toISOString(),
    workspaceId,
    payload,
  } as OrchestrationEvent;
  act(() => {
    for (const handler of events.handlers) handler(event);
  });
}

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

function projectAppTab(overrides: Partial<PanelTab> = {}): PanelTab {
  return {
    id: "t-app",
    kind: "app",
    title: "HTML Editor",
    source: { appName: "html-editor", projectId: PROJECT_ID, workspaceId: WS_ID },
    openedBy: "agent",
    openedAt: 1,
    ...overrides,
  };
}

function panelsApi(tabs: PanelTab[], activeTabId: string | null = tabs[0]?.id ?? null): PanelsApi {
  return {
    state: { tabs, activeTabId, rev: 1 },
    loaded: true,
    activeTab: tabs.find((t) => t.id === activeTabId) ?? null,
    open: vi.fn(async () => ({ ok: true })),
    focus: vi.fn(),
    close: vi.fn(),
    saveView: vi.fn(),
    fileSaved: vi.fn(),
  };
}

async function waitForApp() {
  const el = await screen.findByTestId("app-frame");
  await waitFor(() => expect(frame.port.onmessage).not.toBeNull());
  return el;
}

const mintCount = () => gw.request.mock.calls.filter(([m]) => m === "apps.session.mint").length;

beforeEach(() => {
  events.handlers.clear();
  frame.port = newPort();
  frame.mounts = 0;
  frame.mintCount = 0;
  frame.diskRev = "rev-1";
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.get") {
      return res({
        ok: true,
        app: { ok: true, manifest: { title: "HTML Editor", description: "", places: ["panel"] }, revision: frame.diskRev },
      });
    }
    if (method === "apps.session.mint") {
      frame.mintCount += 1;
      const id = String(frame.mintCount).padStart(32, "0");
      return res({
        credential: "appcred_" + id, // secret-scan-ok
        instanceId: `app_${id}`,
        src: `/__files__/app_${id}/`,
        expiresAt: Date.now() + 15 * 60_000,
      });
    }
    return res({ ok: true });
  });
});

describe("a project app tab's newer-version bar", () => {
  it("shows in the app bar when a file in the app's own folder changes, without touching the frame", async () => {
    const tab = projectAppTab();
    const { container } = render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    const frameBefore = await waitForApp();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(NOTICE_WORDS);
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
    expect(container.querySelector("[data-app-bar] [data-app-newer-version]")).toBe(notice);
    expect(container.querySelector("[data-app-bar] [data-app-menu]")).not.toBeNull();
    expect(container.querySelector("[data-app-frame-bar]")).toBeNull();

    // Several writes in a row stay one line and never remount or re-mint the frame.
    frame.diskRev = "rev-3";
    emitFiles(WS_ID, { paths: ["apps/html-editor/style.css", "apps/html-editor/lib/editor.js"] });
    await flushMicrotasks();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(screen.getByTestId("app-frame")).toBe(frameBefore);
    expect(frame.mounts).toBe(1);
    expect(mintCount()).toBe(1);
  });

  it("stays away for a late watcher event announcing the version already loaded on open", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    // Agent wrote rev-1 before opening; watcher flushes that same write seconds later.
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    // A real later write brings the line.
    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();
  });

  it("stays away for a duplicate watcher event after Reload, then shows on a real later write", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    // First announcement (tool write) brings the line.
    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { origin: "builtin_tool", action: "write", path: "apps/html-editor/index.html" });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    // Person presses Reload and loads rev-2.
    frame.port = newPort();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    await waitFor(() => expect(mintCount()).toBe(2));
    await waitForApp();

    // Delayed watcher event for that same rev-2 write must not bring the line back.
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    // A real later write (rev-3) brings the line.
    frame.diskRev = "rev-3";
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();
  });

  it("stays away for a duplicate watcher event after Dismiss, then shows on a real later write", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    const firstFrame = await waitForApp();

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { origin: "builtin_tool", action: "write", path: "apps/html-editor/index.html" });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    // Person presses x to close the line.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    expect(screen.getByTestId("app-frame")).toBe(firstFrame);
    expect(mintCount()).toBe(1);

    // Delayed watcher event for that same rev-2 write must not re-open the line.
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    // A real later write (rev-3) brings the line back.
    frame.diskRev = "rev-3";
    emitFiles(WS_ID, { origin: "watcher", action: "fs_change", path: "apps/html-editor/index.html" });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();
  });

  it("stays away for a cut list, a full sync, dot folders, traversal, other folders, and other projects", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();
    frame.diskRev = "rev-2";

    emitFiles(WS_ID, { pathsTruncated: true, paths: ["other.txt"] });
    emitFiles(WS_ID, { pathsTruncated: true, paths: ["apps/html-editor/index.html"] });
    emitFiles(WS_ID, { action: "sync_all" });
    emitFiles(WS_ID, { action: "sync_all", paths: [] });
    emitFiles(WS_ID, { paths: ["apps/.html-editor.1234.tmp/index.html"] });
    emitFiles(WS_ID, { paths: ["apps/html-editor/.staging/index.html"] });
    emitFiles(WS_ID, { paths: [".staging/apps/html-editor/index.html"] });
    emitFiles(WS_ID, { paths: ["apps/html-editor/../html-editor/index.html"] });
    emitFiles(WS_ID, { paths: ["apps/other-app/index.html"] });
    emitFiles(WS_ID, { paths: ["apps/html-editor-2/index.html"] });
    emitFiles(WS_ID, { paths: ["notes/readme.md"] });
    emitFiles("ws-another-project", { paths: ["apps/html-editor/index.html"] });
    await flushMicrotasks();

    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    expect(frame.mounts).toBe(1);
    expect(mintCount()).toBe(1);
  });

  it("shows when another tab is in front and is waiting when the person switches back", async () => {
    const app = projectAppTab();
    const other: PanelTab = { id: "t-other", kind: "url", title: "Other", source: {}, openedBy: "operator", openedAt: 2 };
    const view = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([app, other], "t-other")} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { paths: ["apps/html-editor/app.js"] });
    await flushMicrotasks();
    view.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([app, other], "t-app")} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    expect(screen.getByText(NOTICE_WORDS)).toBeInTheDocument();
    expect(frame.mounts).toBe(1);
    expect(mintCount()).toBe(1);
  });

  it("brings the line when an agent asks for reload, without touching the frame, and ignores an already-present reloadAt on mount", async () => {
    const initial = projectAppTab({ reloadAt: 100 });
    const view = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([initial])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    const frameBefore = await waitForApp();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    const reloaded = projectAppTab({ reloadAt: 200 });
    view.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([reloaded])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    expect(screen.getByText(NOTICE_WORDS)).toBeInTheDocument();
    expect(screen.getByTestId("app-frame")).toBe(frameBefore);
    expect(frame.mounts).toBe(1);
    expect(mintCount()).toBe(1);
  });

  it("Reload opens the new version at the view the app was showing", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    const firstFrame = await waitForApp();
    expect(firstFrame.getAttribute("data-src")).toBe(`/__files__/app_${"1".padStart(32, "0")}/?chat=agent%3Amain%3Achat-1`);

    act(() => frame.port.onmessage?.({ data: { t: "view", query: "chat=agent:main:chat-1&tab=preview" } }));

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    frame.port = newPort();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    await waitFor(() => expect(mintCount()).toBe(2));
    const nextFrame = await screen.findByTestId("app-frame");
    expect(nextFrame.getAttribute("data-src")).toBe(
      `/__files__/app_${"2".padStart(32, "0")}/?chat=agent%3Amain%3Achat-1&tab=preview`,
    );
  });

  it("never shows for Arc's own apps or for a tab outside a chat", async () => {
    frame.diskRev = "rev-2";
    const arcTab: PanelTab = {
      id: "t-arc",
      kind: "app",
      title: "Live arc",
      source: { appName: "arc-live", workspaceId: WS_ID },
      openedBy: "agent",
      openedAt: 1,
    };
    const arcView = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([arcTab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();
    emitFiles(WS_ID, { paths: ["apps/arc-live/index.html"] });
    arcView.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([{ ...arcTab, reloadAt: 500 }])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    arcView.unmount();

    const pageAppTab = projectAppTab();
    const pageView = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([pageAppTab])} />
      </MemoryRouter>,
    );
    await waitForApp();
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    pageView.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([{ ...pageAppTab, reloadAt: 500 }])} />
      </MemoryRouter>,
    );
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
  });

  it("clears the bar when Reload finishes loading a revision that arrived mid-reload, but keeps it if a newer write landed after reload read", async () => {
    const tab = projectAppTab();
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    let releaseMint!: () => void;
    let mintStarted!: () => void;
    const waitForMintStart = new Promise<void>((r) => {
      mintStarted = r;
    });
    const baseImpl = gw.request.getMockImplementation()!;
    gw.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "apps.session.mint") {
        mintStarted();
        await new Promise<void>((r) => {
          releaseMint = r;
        });
      }
      return baseImpl(method, params);
    });

    // Agent writes rev-3 before Reload's apps.get runs, and its watcher event arrives while mint is in flight.
    frame.diskRev = "rev-3";
    frame.port = newPort();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitForMintStart;
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    // Once mint resolves with rev-3 loaded, the bar must clear.
    act(() => releaseMint());
    await waitFor(() => expect(screen.queryByText(NOTICE_WORDS)).toBeNull());

    // Conversely, if Reload read rev-4 and rev-5 arrives while mint is still in flight, the bar must stay up for rev-5.
    frame.diskRev = "rev-4";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    let releaseMint2!: () => void;
    let mintStarted2!: () => void;
    const waitForMintStart2 = new Promise<void>((r) => {
      mintStarted2 = r;
    });
    gw.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "apps.session.mint") {
        mintStarted2();
        await new Promise<void>((r) => {
          releaseMint2 = r;
        });
      }
      return baseImpl(method, params);
    });

    frame.port = newPort();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitForMintStart2;
    frame.diskRev = "rev-5";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    act(() => releaseMint2());
    await flushMicrotasks();
    expect(screen.getByText(NOTICE_WORDS)).toBeInTheDocument();
  });

  it("stays away when a poll event for the same write races with Dismiss after an agent reload", async () => {
    const tab = projectAppTab();
    const view = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([tab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    // Agent writes rev-2 and bumps reloadAt before the 2.5 s event poll delivers workspace.files.updated.
    frame.diskRev = "rev-2";
    view.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([projectAppTab({ reloadAt: 300 })])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    expect(screen.getByText(NOTICE_WORDS)).toBeInTheDocument();

    // Hold Dismiss's baseline sync apps.get in flight while the delayed poll event for rev-2 arrives.
    const baseImpl = gw.request.getMockImplementation()!;
    let releaseSync!: () => void;
    let heldFirst = false;
    gw.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "apps.get" && !heldFirst) {
        heldFirst = true;
        await new Promise<void>((r) => {
          releaseSync = r;
        });
      }
      return baseImpl(method, params);
    });

    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    await flushMicrotasks();
    act(() => releaseSync());
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    // A real later write still brings the bar.
    frame.diskRev = "rev-3";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();
  });

  it("resets the bar and seen revision when the same tab switches to another app", async () => {
    const firstTab = projectAppTab();
    const view = render(
      <MemoryRouter>
        <PanelHost panels={panelsApi([firstTab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    await waitForApp();

    frame.diskRev = "rev-2";
    emitFiles(WS_ID, { paths: ["apps/html-editor/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    // Switch the same tab id to another project app: bar must clear and late event for its loaded rev must stay quiet.
    frame.diskRev = "other-1";
    frame.port = newPort();
    const secondTab = projectAppTab({
      title: "Other App",
      source: { appName: "other-app", projectId: PROJECT_ID, workspaceId: WS_ID },
    });
    view.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([secondTab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    await waitFor(() => expect(mintCount()).toBe(2));
    emitFiles(WS_ID, { paths: ["apps/other-app/index.html"] });
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();

    // A real write to other-app brings the bar; switching the same tab to an Arc app clears it cleanly.
    frame.diskRev = "other-2";
    emitFiles(WS_ID, { paths: ["apps/other-app/index.html"] });
    expect(await screen.findByText(NOTICE_WORDS)).toBeInTheDocument();

    frame.port = newPort();
    const arcTab = projectAppTab({
      title: "Live arc",
      source: { appName: "arc-live", workspaceId: WS_ID },
    });
    view.rerender(
      <MemoryRouter>
        <PanelHost panels={panelsApi([arcTab])} sessionKey={CHAT} />
      </MemoryRouter>,
    );
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
    await flushMicrotasks();
    expect(screen.queryByText(NOTICE_WORDS)).toBeNull();
  });
});
