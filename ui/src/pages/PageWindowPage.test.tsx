/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageAppRenderProps } from "@/components/pages/PageView";
import { DEFAULT_DASHBOARD_ITEMS, type AppPage } from "@/components/pages/page-types";
import type { ResponseFrame } from "@/gateway/types";

const gw = vi.hoisted(() => ({
  pages: [] as AppPage[],
  request: vi.fn(),
  on: vi.fn(() => () => {}),
}));
const arcState = vi.hoisted(() => ({
  settled: true,
  failed: false,
  notSetUp: false,
  pretend: false,
  chat: "agent:main:aa:arc" as string | null,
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
  useArcTarget: () => arcState,
}));

import PageWindowPage from "./PageWindowPage";

const res = (payload: unknown): ResponseFrame => ({ type: "res", id: "1", ok: true, payload });

const DASHBOARD_PAGE: AppPage = {
  id: "dashboard",
  title: "Dashboard",
  onMenu: true,
  items: [...DEFAULT_DASHBOARD_ITEMS],
};

const OPS_PAGE: AppPage = {
  id: "ops",
  title: "Ops",
  onMenu: true,
  items: [
    { id: "spend", title: "Spend", scope: "project", what: { kind: "app", ref: { source: "arc", name: "spend-app" } } },
    { id: "logs", title: "Logs", scope: "project", what: { kind: "app", ref: { source: "arc", name: "logs-app" } } },
  ],
};

const LIVE_ARC_PAGE: AppPage = {
  id: "arc-live",
  title: "Live arc",
  onMenu: true,
  items: [
    { id: "arc-live", title: "Live arc", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" } } },
  ],
};

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>;
}

function openWindowRoute(
  href: string,
  options: {
    renderApp?: (props: PageAppRenderProps) => React.ReactNode;
    renderArcPage?: () => React.ReactNode;
  } = {},
) {
  return render(
    <MemoryRouter initialEntries={[href]}>
      <Where />
      <Routes>
        <Route
          path="/pages/window/:pageId"
          element={
            <PageWindowPage
              renderArcPage={options.renderArcPage ?? (() => <div data-testid="real-dashboard">DashboardHome</div>)}
              renderApp={
                options.renderApp ??
                ((props) => (
                  <div data-testid={`app-${props.appRef.name}`} data-view={props.activeView ?? ""}>
                    {props.appRef.name}
                  </div>
                ))
              }
            />
          }
        />
        <Route
          path="/pages/window/:pageId/:itemId"
          element={
            <PageWindowPage
              renderArcPage={options.renderArcPage ?? (() => <div data-testid="real-dashboard">DashboardHome</div>)}
              renderApp={
                options.renderApp ??
                ((props) => (
                  <div data-testid={`app-${props.appRef.name}`} data-view={props.activeView ?? ""}>
                    {props.appRef.name}
                  </div>
                ))
              }
            />
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

let closeSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  gw.pages = [DASHBOARD_PAGE, OPS_PAGE, LIVE_ARC_PAGE];
  arcState.settled = true;
  arcState.failed = false;
  arcState.notSetUp = false;
  arcState.pretend = false;
  arcState.chat = "agent:main:aa:arc";
  gw.request.mockReset();
  gw.request.mockImplementation(async (method: string) => {
    if (method === "apps.pages.list") return res({ pages: gw.pages });
    return res({ ok: true });
  });
  closeSpy = vi.spyOn(window, "close").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  closeSpy.mockRestore();
  delete document.documentElement.dataset.pageWindow;
});

describe("PageWindowPage", () => {
  it("renders /pages/window/dashboard full-bleed with no sidebar or shell corner clearance and switches tabs in URL", async () => {
    openWindowRoute("/pages/window/dashboard");

    expect(await screen.findByTestId("real-dashboard")).toBeInTheDocument();
    expect(document.documentElement.dataset.pageWindow).toBe("dashboard");
    const headerWrapper = document.querySelector("[data-page-view] > div") as HTMLElement;
    expect(headerWrapper.hasAttribute("data-first-header-row")).toBe(false);
    expect(headerWrapper.className).not.toContain("md:pt-14");

    for (const label of ["Board", "Running", "Activity", "Organization", "Tasks", "Decisions"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }

    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/pages/window/dashboard/tasks");
    expect(screen.getByTestId("app-arc-live")).toHaveAttribute("data-view", "tasks");
  });

  it("hides arc-only Dashboard tabs when the selected project has no arc", async () => {
    arcState.chat = null;
    openWindowRoute("/pages/window/dashboard");

    expect(await screen.findByTestId("real-dashboard")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Running" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Activity" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Organization" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Decisions" })).toBeNull();
  });

  it("renders a custom page at /pages/window/:pageId/:itemId and keeps visited tabs mounted", async () => {
    let spendMounts = 0;
    function CountingApp(props: PageAppRenderProps) {
      useEffect(() => {
        if (props.appRef.name === "spend-app") spendMounts += 1;
      }, [props.appRef.name]);
      return <div data-testid={`app-${props.appRef.name}`}>{props.appRef.name}</div>;
    }

    openWindowRoute("/pages/window/ops", { renderApp: (props) => <CountingApp {...props} /> });
    expect(await screen.findByTestId("app-spend-app")).toBeInTheDocument();
    expect(spendMounts).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Logs" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/pages/window/ops/logs");
    expect(screen.getByTestId("app-logs-app")).toBeInTheDocument();
    expect(screen.getByTestId("app-spend-app").closest("[data-page-slot]")).toHaveClass("hidden");

    fireEvent.click(screen.getByRole("button", { name: "Spend" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/pages/window/ops");
    expect(spendMounts).toBe(1);
  });

  it("shows 'This page is no longer here' with Close when the page does not exist", async () => {
    openWindowRoute("/pages/window/gone");

    expect(await screen.findByText("This page is no longer here")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("forwards ?tab=<tab> on /pages/window/arc-live to the whole-app slot", async () => {
    openWindowRoute("/pages/window/arc-live?tab=tasks");
    const app = await screen.findByTestId("app-arc-live");
    expect(app).toHaveAttribute("data-view", "tasks");
  });
});
