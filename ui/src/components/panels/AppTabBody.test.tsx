/** @vitest-environment jsdom */
/**
 * An app tab's body (`AppTabBody.tsx`): one of Arc's own apps beside the chat, minted for the side panel in the chat's
 * project, opened at the tab's saved view or at this chat's arc, saving each view the app says it shows, and moving
 * (not copying) to a window of its own on pop-out. The frame is faked to hand the page its port at once, and the
 * app's project is stood in for (`useAppProject` has its own reads).
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";
import { PanelControlsSlotProvider } from "./panel-controls-slot";
import type { PanelsApi } from "./usePanels";
import type { PanelTab } from "./types";

const ID = "5".repeat(32);
const SESSION = { credential: "appcred_" + "e".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 };
const CHAT = "agent:main:main";

const gw = vi.hoisted(() => ({
  places: ["page", "panel", "window"] as string[],
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));
const viewport = vi.hoisted(() => ({ phone: false }));
type FakePort = { postMessage: ReturnType<typeof vi.fn>; onmessage: null | ((event: { data: unknown }) => void); close: () => void };
/** A new port each test: a host the last test left closing never holds this test's. */
const newPort = (): FakePort => ({ postMessage: vi.fn(), onmessage: null, close: () => {} });
const frame = vi.hoisted(() => ({ port: null as unknown as FakePort }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => viewport.phone }));
vi.mock("@/components/apps/useAppProject", () => ({ useAppProject: () => ({ status: "ready", projectId: "proj-a" }) }));
/** The pane's opener (`useOpenAppInPanel`), stood in: what the app menu asks the pane to show (A-1126-02). */
const paneOpen = vi.hoisted(() => vi.fn(async (_name: string, _title: string, _view?: unknown) => true));
vi.mock("@/components/apps/useOpenAppInPanel", () => ({ useOpenAppInPanel: () => paneOpen }));
// The page context an app is told (`useAppContext`) reads the picker's project.
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ ready: true, scopeProjectId: "proj-a", lastProjectId: "proj-a" }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "dark" }),
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ src, title, onPort, elementRef }: { src: string; title: string; onPort: (port: unknown) => void; elementRef?: { current: HTMLIFrameElement | null } }) => {
    const own = useRef<HTMLIFrameElement | null>(null);
    useEffect(() => onPort(frame.port), [onPort]);
    // The person's press is in this app: its frame has the page's focus (an open is taken only then), once, on mount.
    useEffect(() => {
      if (elementRef) elementRef.current = own.current;
      own.current?.focus();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return <iframe ref={own} data-testid="app-frame" data-src={src} title={title} tabIndex={0} />;
  },
}));

import { AppTabBody } from "./AppTabBody";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function appTab(view?: PanelTab["view"]): PanelTab {
  return { id: "tab-app", kind: "app", title: "Live arc", source: { appName: "arc-live" }, view, openedBy: "agent", openedAt: 0 };
}

function fakePanels() {
  return { saveView: vi.fn(), close: vi.fn() } as unknown as PanelsApi & { saveView: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
}

const slots: HTMLElement[] = [];

function openTab(tab: PanelTab = appTab(), panels = fakePanels()) {
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  slots.push(slot);
  render(
    <MemoryRouter initialEntries={["/chat/agent/main/main"]}>
      <PanelControlsSlotProvider slot={slot}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <Where />
                <AppTabBody tab={tab} panels={panels} sessionKey={CHAT} />
              </>
            }
          />
        </Routes>
      </PanelControlsSlotProvider>
    </MemoryRouter>,
  );
  return { panels, slot };
}

/** What the app sends over its port. */
const fromApp = (data: unknown) => act(() => frame.port.onmessage?.({ data }));
/**
 * The app's frame shown and its port wired. The page wires the port in an effect once its host is ready, which may be a
 * render after the frame shows; an app speaks only once it has its port, so a test does too. Sending before it was
 * the flake (1 or 2 of 15 at random, run alone): the message was dropped unread, as in app-page-open.test.tsx.
 */
async function appReady() {
  await screen.findByTestId("app-frame");
  await waitFor(() => expect(frame.port.onmessage).not.toBeNull());
}
const frameSrc = async () => (await screen.findByTestId("app-frame")).getAttribute("data-src");
/** The app menu in the app's bar, and its "In its own window" (`AppPlaceMenu`): where the band's pop-out went. */
async function popOutFromMenu() {
  // Radix opens the menu from the keyboard in jsdom, which has no pointer events.
  fireEvent.keyDown(screen.getByRole("button", { name: /app menu/ }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "In its own window" }));
}
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

let openWindow: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // The person's hand is on the page (a click in the frame activates it); jsdom has no user activation of its own.
  Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
  frame.port = newPort();
  gw.places = ["page", "panel", "window"];
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string, params: { sessionKey?: string }) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Live arc", description: "An arc as it runs.", places: gw.places } } });
    if (method === "apps.session.mint") return res(SESSION);
    if (method === "session_index.get") return res({ session: { sessionKey: params.sessionKey, trashed: false, projectId: "proj-a" } });
    return res({ ok: true });
  });
  openWindow = vi.spyOn(window, "open").mockReturnValue({} as Window);
});

afterEach(() => {
  openWindow.mockRestore();
  for (const slot of slots.splice(0)) slot.remove();
});

describe("an app tab's body", () => {
  it("mints the app for the side panel in the chat's project, and tells it Arc's look", async () => {
    openTab();
    await appReady();
    expect(gw.request).toHaveBeenCalledWith("apps.get", { ref: { source: "arc", name: "arc-live" } });
    expect(gw.request.mock.calls.filter(([method]) => method === "apps.session.mint")).toEqual([
      ["apps.session.mint", { source: "arc", name: "arc-live", projectId: "proj-a" }],
    ]);
    await waitFor(() => expect(frame.port.postMessage).toHaveBeenCalledWith({ t: "theme", mode: "dark" }));
  });

  it("does not open an app whose manifest does not name the side panel, and mints nothing", async () => {
    gw.places = ["page"];
    openTab();
    expect(await screen.findByText("This app is not made to open in a side panel.")).toBeInTheDocument();
    expect(gw.request.mock.calls.map(([method]) => method)).not.toContain("apps.session.mint");
    expect(screen.queryByTestId("app-frame")).toBeNull();
  });

  it("opens at this chat's arc when the tab has no saved view", async () => {
    openTab();
    expect(await frameSrc()).toBe(`${SESSION.src}?chat=agent%3Amain%3Amain`);
  });

  it("opens at the tab's saved view when it has one", async () => {
    openTab(appTab({ query: "chat=agent%3Amain%3Aother&tab=organization" }));
    expect(await frameSrc()).toBe(`${SESSION.src}?chat=agent%3Amain%3Aother&tab=organization`);
  });

  it("opens at this chat's arc when the saved view is not one it would keep", async () => {
    openTab(appTab({ query: "Tab=%0A&chat=agent%3Amain%3Aother" }));
    expect(await frameSrc()).toBe(`${SESSION.src}?chat=agent%3Amain%3Amain`);
  });

  it("saves the view the app says it shows to the tab, rebuilt, and drops one it would not keep", async () => {
    const { panels } = openTab();
    await appReady();
    fromApp({ t: "view", query: "chat=agent:main:main&tab=organization" });
    fromApp({ t: "view", query: "tab=%0A" });
    fromApp({ t: "view", query: "tab=organization", href: "/admin" });
    expect(panels.saveView.mock.calls).toEqual([["tab-app", { query: "chat=agent%3Amain%3Amain&tab=organization" }]]);
  });

  it("pops out from the app menu to the app's window at the view it shows, then closes the tab", async () => {
    const { panels } = openTab();
    await appReady();
    fromApp({ t: "view", query: "chat=agent:main:main&tab=organization" });
    await popOutFromMenu();
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(openWindow.mock.calls[0][0]).toBe("/apps/window/arc/arc-live/?chat=agent%3Amain%3Amain&tab=organization&Chat=agent%3Amain%3Amain");
    expect(openWindow.mock.calls[0][1]).toBe("_blank");
    // Not noopener: the window hands what the app asks to open back to this one.
    expect(String(openWindow.mock.calls[0][2])).not.toContain("noopener");
    expect(panels.close.mock.calls).toEqual([["tab-app"]]);
  });

  it("pops out with the tab's own chat outside the view, so the window's project cannot be the app's to choose", async () => {
    openTab();
    await appReady();
    // The app says it shows a chat that has no row, then asks to pop out (the review's P1 scenario).
    fromApp({ t: "view", query: "chat=agent:x:nope" });
    fromApp({ t: "popout" });
    const href = String(openWindow.mock.calls[0][0]);
    const search = new URLSearchParams(href.split("?")[1]);
    expect(search.get("Chat")).toBe(CHAT);
    expect(search.get("chat")).toBe("agent:x:nope");
    // The app cannot send the host's parameter itself: a view carrying it is not kept.
    fromApp({ t: "view", query: "Chat=agent:x:nope" });
    expect(new URLSearchParams(String(openWindow.mock.calls[0][0]).split("?")[1]).get("Chat")).toBe(CHAT);
  });

  it("pops out when the app asks with { t: popout }, at the view it opened with", async () => {
    const { panels } = openTab();
    await appReady();
    fromApp({ t: "popout" });
    expect(openWindow.mock.calls.map((call) => call[0])).toEqual(["/apps/window/arc/arc-live/?chat=agent%3Amain%3Amain&Chat=agent%3Amain%3Amain"]);
    expect(panels.close.mock.calls).toEqual([["tab-app"]]);
  });

  it("ignores a pop-out that carries anything more", async () => {
    const { panels } = openTab();
    await appReady();
    fromApp({ t: "popout", href: "https://evil.example.com/" });
    expect(openWindow).not.toHaveBeenCalled();
    expect(panels.close).not.toHaveBeenCalled();
  });

  it("keeps the tab when the browser opened no window", async () => {
    openWindow.mockReturnValue(null);
    const { panels } = openTab();
    await appReady();
    await popOutFromMenu();
    fromApp({ t: "popout" });
    expect(openWindow).toHaveBeenCalledTimes(2);
    expect(panels.close).not.toHaveBeenCalled();
    expect(screen.getByTestId("app-frame")).toBeInTheDocument();
  });

  it("opens what the app asks for in the main pane, and the tab stays", async () => {
    const { panels } = openTab();
    await appReady();
    fromApp({ t: "open", kind: "chat", ref: "agent:main:other" });
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/chat/agent/main/other"));
    await settle();
    expect(panels.close).not.toHaveBeenCalled();
    expect(screen.getByTestId("app-frame")).toBeInTheDocument();
  });

  it("navigates to /inbox/<id> when an app asks for the Inbox on a phone width", async () => {
    viewport.phone = true;
    try {
      openTab();
      await appReady();
      fromApp({ t: "open", kind: "inbox", ref: "op_live_1" });
      await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/inbox/op_live_1"));
    } finally {
      viewport.phone = false;
    }
  });
});

describe("the preview pane's way of showing the app, from the app menu (A-1126-02)", () => {
  async function chooseInPane(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: /app menu/ }), { key: "Enter" });
    const sub = await screen.findByRole("menuitem", { name: "In the preview pane" });
    fireEvent.keyDown(sub, { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  }

  beforeEach(() => paneOpen.mockClear());

  it("turns the open pane to one tab alone at once, under its own title, and closes this one", async () => {
    const { panels } = openTab();
    await chooseInPane("Activity alone");
    await waitFor(() => expect(paneOpen).toHaveBeenCalledWith("arc-live", expect.any(String), { panel: "tab", tab: "activity" }));
    // The chosen view goes to the opener as chosen, which opens it as a fresh tab (open-app-in-panel.test.tsx).
    await waitFor(() => expect(panels.close).toHaveBeenCalledWith("tab-app"));
  });

  it("ticks the way this tab shows the app, and turns a one-tab pane back to the whole app", async () => {
    const tab = { ...appTab(), source: { appName: "arc-live", query: "tab=activity&single=1" } };
    const { panels } = openTab(tab);
    fireEvent.keyDown(screen.getByRole("button", { name: /app menu/ }), { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "In the preview pane" }), { key: "ArrowRight" });
    expect(await screen.findByRole("menuitemradio", { name: "Activity alone" })).toHaveAttribute("data-state", "checked");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Whole app" }));
    await waitFor(() => expect(paneOpen).toHaveBeenCalledWith("arc-live", expect.any(String), { panel: "whole" }));
    await waitFor(() => expect(panels.close).toHaveBeenCalledWith("tab-app"));
  });

  it("leaves the pane alone when the choice is the way it already shows", async () => {
    const { panels } = openTab();
    await chooseInPane("Whole app");
    await settle();
    expect(paneOpen).not.toHaveBeenCalled();
    expect(panels.close).not.toHaveBeenCalled();
  });
});
