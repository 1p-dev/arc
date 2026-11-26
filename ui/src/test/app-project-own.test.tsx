import { render, renderHook, screen } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResponseFrame } from "@/gateway/types";

/**
 * A project's own app opens with no approval step and stays with its own project (A-1126-04, D-1125-app-reach): as a
 * page, in its own window and beside a chat, it is read and minted by its own ref, whatever project the sidebar has
 * selected, whatever project the chat beside it is in, and after the person switches project. An address whose project
 * is not a project id opens nothing.
 */

const ID = "7".repeat(32);
const SESSION = { credential: "appcred_" + "e".repeat(32), instanceId: ID, src: `/__files__/app_${ID}/`, expiresAt: Date.now() + 15 * 60_000 }; // secret-scan-ok
const P = "aaaaaaaa-0000-4000-8000-00000000000a";
const HOST = "agent:main:host";

const gw = vi.hoisted(() => ({ status: "connected", request: vi.fn(), on: vi.fn(() => () => {}), socketUrl: "wss://arc.example.com/ws" }));
const project = vi.hoisted(() => ({ value: { ready: true, scopeProjectId: "proj-selected", lastProjectId: "proj-selected" } }));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => project.value,
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));
vi.mock("@/site-assist/SiteAssistContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/site-assist/SiteAssistContext")>()),
  useAssistDefinition: () => {},
}));
vi.mock("@/components/apps/app-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/app-socket")>()),
  openAppSocket: () => ({ status: "connected", request: vi.fn(async () => ({ type: "res", id: "1", ok: true, payload: {} })), close: () => {} }),
}));
vi.mock("@/components/apps/useOpenAppInPanel", () => ({ useOpenAppInPanel: () => vi.fn(async () => true) }));
vi.mock("@/components/apps/AppFrame", () => ({
  AppFrame: ({ src, onPort }: { src: string; onPort: (port: unknown) => void }) => {
    useEffect(() => onPort({ postMessage: () => {}, onmessage: null, close: () => {} }), [onPort]);
    return <div data-testid="app-frame" data-src={src} />;
  },
}));

import AppPage from "@/pages/AppPage";
import { useAppContext } from "@/components/apps/useAppContext";
import AppWindowPage from "@/pages/AppWindowPage";
import { AppTabBody } from "@/components/panels/AppTabBody";
import type { PanelsApi } from "@/components/panels/usePanels";
import type { PanelTab } from "@/components/panels/types";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload }) as ResponseFrame;
const calls = (name: string) => gw.request.mock.calls.filter(([method]) => method === name).map(([, params]) => params);
const settle = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};
const OWN = { source: "project", projectId: P, name: "standup" };

function routed(href: string) {
  return (
    <MemoryRouter initialEntries={[href]}>
      <Routes>
        <Route path="/apps/arc/:name" element={<AppPage />} />
        <Route path="/apps/project/:projectId/:name" element={<AppPage />} />
        <Route path="/apps/window/arc/:name" element={<AppWindowPage />} />
        <Route path="/apps/window/project/:projectId/:name" element={<AppWindowPage />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  project.value = { ready: true, scopeProjectId: "proj-selected", lastProjectId: "proj-selected" };
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Standup", description: "", places: ["page", "panel", "window"] } } });
    if (method === "apps.session.mint") return res(SESSION);
    // The host's chat is in another project: a project's own app must not follow it.
    if (method === "session_index.get") return res({ session: { sessionKey: HOST, projectId: "proj-chat" } });
    return res({ ok: true });
  });
});

describe("a project's own app", () => {
  it("opens as a page by its own ref, in its own project, and stays there when the person switches project", async () => {
    const view = render(routed(`/apps/project/${P}/standup?chat=${HOST}`));
    await screen.findByTestId("app-frame");
    expect(calls("apps.get")).toEqual([{ ref: OWN }]);
    expect(calls("apps.session.mint")).toEqual([OWN]);
    project.value = { ready: true, scopeProjectId: "proj-other", lastProjectId: "proj-other" };
    view.rerender(routed(`/apps/project/${P}/standup?chat=${HOST}`));
    await settle();
    expect(calls("apps.session.mint")).toEqual([OWN]);
    expect(calls("session_index.get")).toEqual([]);
  });

  it("opens in its own window by its own ref, not in the project of the chat it popped out beside", async () => {
    const view = render(routed(`/apps/window/project/${P}/standup/?Chat=${encodeURIComponent(HOST)}`));
    await screen.findByTestId("app-frame");
    expect(calls("apps.session.mint")).toEqual([OWN]);
    project.value = { ready: true, scopeProjectId: "proj-other", lastProjectId: "proj-other" };
    view.rerender(routed(`/apps/window/project/${P}/standup/?Chat=${encodeURIComponent(HOST)}`));
    await settle();
    expect(calls("apps.session.mint")).toEqual([OWN]);
    // Only Arc's own apps name an install manifest of their own.
    expect(document.querySelector('link[rel="manifest"][href^="/__apps__"]')).toBeNull();
  });

  it("opens beside a chat in its own project, not the chat's", async () => {
    const panels = { saveView: vi.fn(), close: vi.fn() } as unknown as PanelsApi;
    const tab = { id: "t1", kind: "app", title: "Standup", source: { appName: "standup", projectId: P } } as unknown as PanelTab;
    const tree = () => (
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panels} sessionKey={HOST} />
      </MemoryRouter>
    );
    const view = render(tree());
    await screen.findByTestId("app-frame");
    expect(calls("apps.session.mint")).toEqual([OWN]);
    project.value = { ready: true, scopeProjectId: "proj-other", lastProjectId: "proj-other" };
    view.rerender(tree());
    await settle();
    expect(calls("apps.session.mint")).toEqual([OWN]);
  });

  // Live check of #362 on mai, 26 Nov 2026: beside a chat of another project the tab handed the app that chat, which
  // the runtime refuses a project's app, so the app showed only the refusal.
  it("beside a chat of another project, is not handed that chat, not even from a view saved with it", async () => {
    const panels = { saveView: vi.fn(), close: vi.fn() } as unknown as PanelsApi;
    const tab = {
      id: "t1",
      kind: "app",
      title: "Standup",
      source: { appName: "standup", projectId: P },
      view: { query: `tab=now&chat=${encodeURIComponent(HOST)}` },
    } as unknown as PanelTab;
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panels} sessionKey={HOST} />
      </MemoryRouter>,
    );
    const shown = await screen.findByTestId("app-frame");
    expect(shown.getAttribute("data-src")).toBe(`${SESSION.src}?tab=now`);
    expect(calls("apps.session.mint")).toEqual([OWN]);
  });

  it("beside a chat of its own project, is handed that chat, as Arc's own app is", async () => {
    gw.request.mockImplementation(async (method: string) => {
      if (method === "apps.get") return res({ ok: true, app: { ok: true, manifest: { title: "Standup", description: "", places: ["panel"] } } });
      if (method === "apps.session.mint") return res(SESSION);
      if (method === "session_index.get") return res({ session: { sessionKey: OWN_CHAT, projectId: P } });
      return res({ ok: true });
    });
    // A chat of its own: the page's catalogue cache keeps a row for a few seconds, per key.
    const OWN_CHAT = "agent:main:own-host";
    const panels = { saveView: vi.fn(), close: vi.fn() } as unknown as PanelsApi;
    const tab = { id: "t1", kind: "app", title: "Standup", source: { appName: "standup", projectId: P } } as unknown as PanelTab;
    render(
      <MemoryRouter>
        <AppTabBody tab={tab} panels={panels} sessionKey={OWN_CHAT} />
      </MemoryRouter>,
    );
    const shown = await screen.findByTestId("app-frame");
    expect(shown.getAttribute("data-src")).toBe(`${SESSION.src}?chat=${encodeURIComponent(OWN_CHAT)}`);
    expect(calls("apps.session.mint")).toEqual([OWN]);
  });

  it("opens nothing, and mints nothing, at an address whose project is not a project id", async () => {
    for (const href of [`/apps/project/proj-a/standup`, `/apps/window/project/${P.toUpperCase()}/standup/`]) {
      const view = render(routed(href));
      expect(await screen.findByText("There is no app with that name.")).toBeTruthy();
      await settle();
      expect([href, calls("apps.session.mint")]).toEqual([href, []]);
      view.unmount();
    }
  });

  it("leaves one of Arc's own apps to open in the selected project, as before", async () => {
    render(routed("/apps/arc/standup?chat="));
    await screen.findByTestId("app-frame");
    expect(calls("apps.session.mint")).toEqual([{ source: "arc", name: "standup", projectId: "proj-selected" }]);
  });
});

describe("the context a project's own app is told", () => {
  // Live check of #378 on mai, 26 Nov 2026: beside a chat of another project the tab no longer passed the chat, but the
  // context still named the chat the page was on, and the app fell back to it and was refused.
  it("does not name the chat the page is on when none is given, where one of Arc's own does", () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <MemoryRouter initialEntries={["/chat/agent/main/other-project"]}>{children}</MemoryRouter>
    );
    const own = renderHook(() => useAppContext({ projectId: P, chat: null, pinned: true }), { wrapper });
    const arcs = renderHook(() => useAppContext({ projectId: "proj-selected", chat: null }), { wrapper });
    const given = renderHook(() => useAppContext({ projectId: P, chat: "agent:main:mine", pinned: true }), { wrapper });
    expect(own.result.current.sessionKey ?? null).toBeNull();
    expect(arcs.result.current.sessionKey).toBe("agent:main:other-project");
    expect(given.result.current.sessionKey).toBe("agent:main:mine");
  });

  // The host stamps the context's project on every call the app makes (`app-connection-host.ts`), and the runtime
  // refuses a project's app a stamp of another project: a pinned app that followed the picker would be refused all.
  it("keeps its own project when the person switches, where one of Arc's own follows the switch", () => {
    const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter>{children}</MemoryRouter>;
    const own = renderHook(() => useAppContext({ projectId: P, chat: null, pinned: true }), { wrapper });
    const arcs = renderHook(() => useAppContext({ projectId: "proj-selected", chat: null }), { wrapper });
    expect([own.result.current.projectId, arcs.result.current.projectId]).toEqual([P, "proj-selected"]);
    project.value = { ready: true, scopeProjectId: "proj-other", lastProjectId: "proj-other" };
    own.rerender();
    arcs.rerender();
    expect([own.result.current.projectId, arcs.result.current.projectId]).toEqual([P, "proj-other"]);
  });
});
