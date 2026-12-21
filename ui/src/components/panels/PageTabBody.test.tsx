/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageAppRenderProps } from "@/components/pages/PageView";
import { DEFAULT_DASHBOARD_ITEMS, type AppPage } from "@/components/pages/page-types";
import type { ResponseFrame } from "@/gateway/types";
import { PanelControlsSlotProvider } from "./panel-controls-slot";
import type { PanelTab } from "./types";
import type { PanelsApi } from "./usePanels";

const gw = vi.hoisted(() => ({
  pages: [] as AppPage[],
  request: vi.fn(),
  on: vi.fn(() => () => {}),
  socketUrl: "wss://arc.example.com/ws",
}));

vi.mock("@/gateway/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/hooks")>()),
  useGateway: () => gw,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => ({ ready: true, allProjects: false, scopeProjectId: "proj-a", lastProjectId: "proj-a" }),
}));
vi.mock("@/components/apps/useArcTarget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/apps/useArcTarget")>()),
  useArcTarget: () => ({ settled: true, failed: false, notSetUp: false, pretend: false, chat: "agent:main:aa:arc" }),
}));

import { PageTabBody } from "./PageTabBody";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });

const DASHBOARD_PAGE: AppPage = {
  id: "dashboard",
  title: "Dashboard",
  onMenu: true,
  items: [...DEFAULT_DASHBOARD_ITEMS],
};

function pageTab(pageId = "dashboard", view?: PanelTab["view"]): PanelTab {
  return {
    id: "t1",
    kind: "page",
    title: "Dashboard",
    source: { pageId },
    view,
    openedBy: "agent",
    openedAt: 1,
  };
}

function fakePanels() {
  return {
    saveView: vi.fn(),
    close: vi.fn(),
  } as unknown as PanelsApi & { saveView: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
}

const slots: HTMLElement[] = [];
let openWindow: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  gw.pages = [DASHBOARD_PAGE];
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.pages.list") return res({ pages: gw.pages });
    return res({ ok: true });
  });
  openWindow = vi.spyOn(window, "open").mockReturnValue({} as Window);
});

afterEach(() => {
  cleanup();
  openWindow.mockRestore();
  for (const slot of slots.splice(0)) slot.remove();
});

function mountPageTab(
  tab: PanelTab = pageTab(),
  options: {
    panels?: ReturnType<typeof fakePanels>;
    onClose?: () => void;
    renderApp?: (props: PageAppRenderProps) => React.ReactNode;
    renderArcPage?: () => React.ReactNode;
  } = {},
) {
  const slot = document.createElement("div");
  document.body.appendChild(slot);
  slots.push(slot);
  const panels = options.panels ?? fakePanels();
  const onClose = options.onClose ?? vi.fn();
  const view = render(
    <MemoryRouter initialEntries={["/chat/agent/main/main"]}>
      <PanelControlsSlotProvider slot={slot}>
        <PageTabBody
          tab={tab}
          panels={panels}
          onClose={onClose}
          renderArcPage={options.renderArcPage ?? (() => <div data-testid="real-dashboard">Real DashboardHome</div>)}
          renderApp={
            options.renderApp ??
            ((props) => (
              <div data-testid="page-app-frame" data-app={props.appRef.name} data-view={props.activeView ?? ""}>
                {props.appRef.name}:{props.activeView}
              </div>
            ))
          }
        />
      </PanelControlsSlotProvider>
    </MemoryRouter>,
  );
  return { view, slot, panels, onClose };
}

describe("PageTabBody", () => {
  it("renders PageView in panel surface without shell corner clearance, keeps visited tabs mounted, and saves inner tab selection", async () => {
    let appMounts = 0;
    function CountingApp(props: PageAppRenderProps) {
      useEffect(() => {
        appMounts += 1;
      }, []);
      return <div data-testid="page-app-frame" data-view={props.activeView ?? ""} />;
    }

    const { panels } = mountPageTab(pageTab("dashboard"), {
      renderApp: (props) => <CountingApp {...props} />,
    });

    // Dashboard tab renders the real DashboardHome component directly (never framed).
    expect(await screen.findByTestId("real-dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("page-app-frame")).toBeNull();
    const headerWrapper = document.querySelector("[data-page-view] > div") as HTMLElement;
    expect(headerWrapper.hasAttribute("data-first-header-row")).toBe(false);
    expect(headerWrapper.className).not.toContain("md:pt-14");

    // Switching to Activity mounts the app frame once and keeps Dashboard mounted (D-8b0b846ef435).
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(panels.saveView).toHaveBeenCalledWith("t1", { itemId: "activity" });
    expect(await screen.findByTestId("page-app-frame")).toHaveAttribute("data-view", "activity");
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("real-dashboard").closest("[data-page-slot]")).toHaveClass("hidden");

    // Switching to Tasks reuses the same mounted frame and switching back to Dashboard keeps it mounted.
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(panels.saveView).toHaveBeenLastCalledWith("t1", { itemId: "tasks" });
    expect(screen.getByTestId("page-app-frame")).toHaveAttribute("data-view", "tasks");
    expect(appMounts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    expect(screen.getByTestId("page-app-frame").closest("[data-page-slot]")).toHaveClass("hidden");
    expect(screen.getByTestId("real-dashboard").closest("[data-page-slot]")).not.toHaveClass("hidden");
    expect(appMounts).toBe(1);
  });

  it("restores the saved inner tab from tab.view and opens the window from the panel tab menu", async () => {
    mountPageTab(pageTab("dashboard", { itemId: "tasks" }));

    expect(await screen.findByTestId("page-app-frame")).toHaveAttribute("data-view", "tasks");

    // Open in a window lives in the panel tab's band menu.
    fireEvent.keyDown(screen.getByRole("button", { name: "Dashboard: page menu" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in a window" }));

    expect(openWindow).toHaveBeenCalledWith(
      "/pages/window/dashboard/tasks",
      "_blank",
      "popup,width=1200,height=800",
    );

    // Switching back to the first tab opens /pages/window/dashboard without a trailing item segment.
    fireEvent.click(screen.getByRole("button", { name: "Dashboard" }));
    fireEvent.keyDown(screen.getByRole("button", { name: "Dashboard: page menu" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in a window" }));

    expect(openWindow).toHaveBeenLastCalledWith(
      "/pages/window/dashboard",
      "_blank",
      "popup,width=1200,height=800",
    );
  });

  it("shows 'This page is no longer here' with Close when the page is missing", async () => {
    const onClose = vi.fn();
    mountPageTab(pageTab("deleted-page"), { onClose });

    expect(await screen.findByText("This page is no longer here")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /page menu/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
