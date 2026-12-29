/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  features: { methods: ["apps.rail.get", "apps.rail.update"], events: [] } as { methods: string[]; events: string[] } | null,
  pages: [] as AppPage[],
  rail: [] as Array<{ kind: string; ref: string; hidden?: boolean }>,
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
  useFeatures: () => state.features,
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

import { showSidebarLayout } from "@/lib/sidebar-layout";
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
  window.localStorage.clear();
  showSidebarLayout("ribbon");
  resetAppPagesSnapshotForTests();
  state.features = { methods: ["apps.rail.get", "apps.rail.update"], events: [] };
  state.pages = [
    buildDefaultDashboardPage(true),
    {
      id: "arc-live",
      title: "Live arc",
      onMenu: true,
      items: [{ id: "arc-live", title: "Live arc", scope: "project", what: { kind: "app", ref: { source: "arc", name: "arc-live" } } }],
    },
    {
      id: "reading",
      title: "Reading",
      onMenu: false,
      items: [],
    },
  ];
  state.rail = [];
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
    if (method === "apps.rail.get") {
      return { type: "res", id: "6", ok: true, payload: { entries: state.rail } };
    }
    if (method === "apps.rail.update") {
      const op = params.op as "add" | "remove";
      const kind = params.kind as string;
      const ref = params.ref as string;
      if (op === "add") {
        if (!state.rail.some((entry) => entry.kind === kind && entry.ref === ref && !entry.hidden)) {
          state.rail = [...state.rail.filter((entry) => !(entry.kind === kind && entry.ref === ref)), { kind, ref }];
        }
        if (kind === "page") {
          state.pages = state.pages.map((p) => (p.id === ref ? { ...p, onMenu: true } : p));
        }
      } else if (op === "remove") {
        state.rail = state.rail.filter((entry) => !(entry.kind === kind && entry.ref === ref));
        if (kind === "page") {
          state.pages = state.pages.map((p) => (p.id === ref ? { ...p, onMenu: false } : p));
        }
      }
      return { type: "res", id: "7", ok: true, payload: { ok: true, entries: state.rail } };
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

afterEach(() => {
  cleanup();
  showSidebarLayout("ribbon");
  window.localStorage.clear();
});

describe("Manage > Apps > Pages tab and New page dialog", () => {
  it("lists pages with their tabs, aligns On the sidebar with the ribbon, and creates a new page with a chosen first tab", async () => {
    mountAt("/apps/pages");

    await screen.findByText("Pages (3)");
    expect(screen.getByText("Board, Running, Activity, Organization, Tasks, Decisions")).toBeInTheDocument();
    expect(screen.getByText("No tabs yet")).toBeInTheDocument();

    // Dashboard switch is disabled & checked.
    const dashSwitch = screen.getByRole("switch", { name: "Dashboard: on the sidebar" });
    expect(dashSwitch).toBeDisabled();
    expect(dashSwitch).toHaveAttribute("aria-checked", "true");

    // On a never-arranged ribbon (apps.rail.get is empty), Live arc reads OFF even though page.onMenu is true.
    const liveSwitch = screen.getByRole("switch", { name: "Live arc: on the sidebar" });
    expect(liveSwitch).toHaveAttribute("aria-checked", "false");

    // Turning Reading on calls apps.rail.update (not a no-op pages.update) and leaves Live arc off.
    const readingSwitch = screen.getByRole("switch", { name: "Reading: on the sidebar" });
    expect(readingSwitch).toHaveAttribute("aria-checked", "false");
    fireEvent.click(readingSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.rail.update", { op: "add", kind: "page", ref: "reading" }),
    );
    await waitFor(() => expect(readingSwitch).toHaveAttribute("aria-checked", "true"));
    expect(liveSwitch).toHaveAttribute("aria-checked", "false");

    // Turning Live arc on adds it to the ribbon without disturbing Reading.
    fireEvent.click(liveSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.rail.update", { op: "add", kind: "page", ref: "arc-live" }),
    );
    await waitFor(() => expect(liveSwitch).toHaveAttribute("aria-checked", "true"));
    expect(state.rail).toEqual([
      { kind: "page", ref: "reading" },
      { kind: "page", ref: "arc-live" },
    ]);

    // Turning Live arc off removes it from the ribbon and leaves Reading untouched.
    fireEvent.click(liveSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.rail.update", { op: "remove", kind: "page", ref: "arc-live" }),
    );
    await waitFor(() => expect(liveSwitch).toHaveAttribute("aria-checked", "false"));
    expect(state.rail).toEqual([{ kind: "page", ref: "reading" }]);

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

  it("reads on for an arranged ribbon holding Live arc and falls back to apps.pages.update on older runtimes", async () => {
    state.rail = [
      { kind: "builtin", ref: "chats" },
      { kind: "page", ref: "arc-live" },
    ];
    mountAt("/apps/pages");
    await screen.findByText("Pages (3)");
    expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "true");
    cleanup();
    gateway.request.mockClear();

    // Older runtime without apps.rail falls back to page.onMenu and apps.pages.update.
    state.features = { methods: [], events: [] };
    state.rail = [];
    mountAt("/apps/pages");
    await screen.findByText("Pages (3)");
    expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "true");
    const readingSwitch = screen.getByRole("switch", { name: "Reading: on the sidebar" });
    fireEvent.click(readingSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.update", { id: "reading", onMenu: true }),
    );
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.get", expect.anything());
  });

  it("reads page.onMenu and writes apps.pages.update in Compact Sidebar layout without touching apps.rail", async () => {
    showSidebarLayout("compact");
    state.rail = [];
    mountAt("/apps/pages");

    await screen.findByText("Pages (3)");
    const liveSwitch = screen.getByRole("switch", { name: "Live arc: on the sidebar" });
    const readingSwitch = screen.getByRole("switch", { name: "Reading: on the sidebar" });
    expect(liveSwitch).toHaveAttribute("aria-checked", "true");
    expect(readingSwitch).toHaveAttribute("aria-checked", "false");
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.get", expect.anything());

    fireEvent.click(readingSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.update", { id: "reading", onMenu: true }),
    );
    await waitFor(() => expect(readingSwitch).toHaveAttribute("aria-checked", "true"));
    expect(liveSwitch).toHaveAttribute("aria-checked", "true");
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.update", expect.anything());
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.get", expect.anything());

    fireEvent.click(liveSwitch);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.update", { id: "arc-live", onMenu: false }),
    );
    await waitFor(() => expect(liveSwitch).toHaveAttribute("aria-checked", "false"));
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.update", expect.anything());
  });

  it("updates On the sidebar switches and write path when switching layouts while Apps > Pages is open", async () => {
    state.rail = [];
    mountAt("/apps/pages");

    await screen.findByText("Pages (3)");
    expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "false");

    // Switching to Compact Sidebar flips Live arc on (from page.onMenu) and uses apps.pages.update.
    act(() => showSidebarLayout("compact"));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "true"),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Reading: on the sidebar" }));
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.pages.update", { id: "reading", onMenu: true }),
    );
    expect(gateway.request).not.toHaveBeenCalledWith("apps.rail.update", expect.anything());

    // Switching back to the ribbon flips Live arc back off and uses apps.rail.update.
    act(() => showSidebarLayout("ribbon"));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "false"),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Live arc: on the sidebar" }));
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.rail.update", { op: "add", kind: "page", ref: "arc-live" }),
    );
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Live arc: on the sidebar" })).toHaveAttribute("aria-checked", "true"),
    );
  });

  it("confirms Delete page on the Pages tab, returns focus on Cancel, and deletes on confirm", async () => {
    mountAt("/apps/pages");

    await screen.findByText("Pages (3)");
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
    await screen.findByText("Pages (2)");
  });
});
