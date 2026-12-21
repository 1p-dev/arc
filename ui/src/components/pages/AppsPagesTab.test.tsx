/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";
import { resetAppPagesSnapshotForTests } from "./useAppPages";

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
});

const P1 = "5c1f2a8e-3b4d-4e6f-8a9b-0c1d2e3f4a5b";

const state = vi.hoisted(() => ({
  pages: [] as AppPage[],
  apps: [] as unknown[],
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: P1,
    selectedProject: { id: P1, name: "Player One" },
    projects: [{ id: P1, name: "Player One" }],
  }),
}));

const gateway = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(() => () => undefined),
  onStatus: vi.fn(() => () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

import Apps from "@/pages/Apps";

function LocationEcho() {
  const { pathname } = useLocation();
  return <div data-testid="current-path">{pathname}</div>;
}

function mountAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <LocationEcho />
        <Routes>
          <Route path="/apps" element={<Apps />} />
          <Route path="/apps/pages" element={<Apps />} />
          <Route path="/pages/:pageId" element={<div data-testid="custom-page-route">Custom Page</div>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  resetAppPagesSnapshotForTests();
  state.pages = [
    buildDefaultDashboardPage(true),
    {
      id: "reading",
      title: "Reading",
      onMenu: false,
      items: [],
    },
  ];
  state.apps = [
    {
      ref: { source: "project", projectId: P1, name: "spend-by-project" },
      key: `project/${P1}/spend-by-project`,
      ok: true,
      manifest: {
        name: "spend-by-project",
        title: "Spend by project",
        description: "Spend tracker",
        places: ["page"],
      },
      trust: "project",
    },
  ];
  state.toastError.mockReset();
  gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "apps.pages.list") {
      return { type: "res", id: "1", ok: true, payload: { pages: state.pages } };
    }
    if (method === "apps.list") {
      return { type: "res", id: "2", ok: true, payload: { apps: state.apps } };
    }
    if (method === "apps.pages.update") {
      state.pages = state.pages.map((p) => (p.id === params.id ? { ...p, ...params } as AppPage : p));
      return { type: "res", id: "3", ok: true, payload: { ok: true, pages: state.pages } };
    }
    if (method === "apps.pages.delete") {
      state.pages = state.pages.filter((p) => p.id !== params.id);
      return { type: "res", id: "5", ok: true, payload: { ok: true, pages: state.pages } };
    }
    if (method === "apps.pages.create") {
      const created: AppPage = {
        id: "spend",
        title: String(params.title),
        onMenu: params.onMenu !== false,
        items: (params.items as AppPage["items"]) ?? [],
      };
      state.pages = [...state.pages, created];
      return { type: "res", id: "4", ok: true, payload: { ok: true, pages: state.pages } };
    }
    return { type: "res", id: "x", ok: true, payload: { placements: { page: [] } } };
  });
});

afterEach(cleanup);

describe("Manage > Apps > Pages tab and New page dialog", () => {
  it("lists pages with their tabs and On the sidebar switch, and creates a new page with a chosen first tab", async () => {
    mountAt("/apps/pages");

    await screen.findByText("Pages (2)");
    expect(screen.getByText("Dashboard, Activity, Organization, Tasks, Decisions")).toBeInTheDocument();
    expect(screen.getByText("No tabs yet")).toBeInTheDocument();

    // Dashboard switch is disabled & checked; Reading switch toggles apps.pages.update
    const dashSwitch = screen.getByRole("switch", { name: "Dashboard: on the sidebar" });
    expect(dashSwitch).toBeDisabled();
    expect(dashSwitch).toHaveAttribute("aria-checked", "true");

    const readingSwitch = screen.getByRole("switch", { name: "Reading: on the sidebar" });
    expect(readingSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(readingSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.update", { id: "reading", onMenu: true }),
    );

    // Open New page dialog
    fireEvent.click(screen.getByRole("button", { name: /New page/i }));
    const nameInput = screen.getByLabelText("Name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Spend" } });

    // Choose a first tab via Change
    fireEvent.click(screen.getByRole("button", { name: "Change first tab" }));
    await screen.findByText("Spend by project");
    fireEvent.click(screen.getByText("Spend by project"));

    // Make page -> calls apps.pages.create and navigates to /pages/spend
    fireEvent.click(screen.getByRole("button", { name: "Make page" }));
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.create", {
        title: "Spend",
        onMenu: true,
        items: [
          {
            id: "spend-by-project",
            title: "Spend by project",
            scope: "project",
            what: {
              kind: "app",
              ref: { source: "project", projectId: P1, name: "spend-by-project" },
            },
          },
        ],
      }),
    );
    await screen.findByTestId("custom-page-route");
    expect(screen.getByTestId("current-path")).toHaveTextContent("/pages/spend");
  });

  it("confirms Delete page on the Pages tab, returns focus on Cancel, and deletes on confirm", async () => {
    mountAt("/apps/pages");

    await screen.findByText("Pages (2)");
    // Dashboard cannot be deleted
    expect(screen.queryByRole("button", { name: "Delete Dashboard" })).toBeNull();

    const deleteTrigger = screen.getByRole("button", { name: "Delete Reading" });
    fireEvent.click(deleteTrigger);

    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText("Delete Reading?")).toBeInTheDocument();
    expect(within(dialog).getByText("Its tabs go with it. The apps stay.")).toBeInTheDocument();
    expect(gateway.request).not.toHaveBeenCalledWith("apps.pages.delete", expect.anything());

    // Cancel changes nothing and returns focus to the Delete Reading button
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(gateway.request).not.toHaveBeenCalledWith("apps.pages.delete", expect.anything());
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(deleteTrigger));

    // Reopen and confirm Delete -> calls apps.pages.delete and updates the list
    fireEvent.click(deleteTrigger);
    const confirmDialog = screen.getByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.delete", { id: "reading" }),
    );
    await screen.findByText("Pages (1)");
  });
});
