/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Apps page (Manage > Apps, `/apps`): one list of Arc's own apps and the project's, each with where it comes from;
 * Open and an On the menu switch for every app that opens as a page, Arc's own or a project's (A-1126-04); the
 * problems of an app that does not read; the switch is `apps.place` / `apps.unplace` for the page place; and the list
 * reads again when the apps change.
 */

const state = vi.hoisted(() => ({
  projectsEnabled: true,
  allProjects: false,
  status: "connected",
  apps: [] as unknown[],
  menu: [] as string[],
  failList: false,
  placeAnswer: null as null | { ok: false; code: string; message: string },
  toastError: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: state.toastError } }));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => {
    const concrete = state.projectsEnabled && !state.allProjects;
    return {
      enabled: state.projectsEnabled,
      ready: true,
      allProjects: state.allProjects,
      scopeProjectId: concrete ? "project-a" : undefined,
      selectedProject: state.allProjects ? null : { id: "project-a", name: "Alpha Project" },
      projects: [
        { id: "project-a", name: "Alpha Project" },
        { id: "project-b", name: "Beta Project" },
      ],
    };
  },
}));

const handlers = vi.hoisted(() => new Map<string, (payload: unknown) => void>());
const gateway = vi.hoisted(() => ({
  request: vi.fn(),
  on: vi.fn(),
  onStatus: vi.fn(() => () => undefined),
}));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: { prompts: [] } }),
  useAssistDefinition: vi.fn(),
  useAssistDefinitions: vi.fn(),
}));

import Apps from "@/pages/Apps";

const manifest = (name: string, title: string, places = ["page"]) => ({ name, title, description: `${title}, in a line.`, places });
const arcApp = (name: string, title: string, places?: string[]) => ({
  ref: { source: "arc", name },
  key: `arc/${name}`,
  ok: true,
  manifest: manifest(name, title, places),
  trust: "arc",
});
const projectApp = (projectId: string, name: string, title: string) => ({
  ref: { source: "project", projectId, name },
  key: `project/${projectId}/${name}`,
  ok: true,
  manifest: manifest(name, title),
  trust: "project",
});
const brokenApp = (projectId: string, name: string, problems: string[]) => ({
  ref: { source: "project", projectId, name },
  key: `project/${projectId}/${name}`,
  ok: false,
  problems,
});

const placed = (keys: string[]) => ({
  placements: { page: keys.map((key) => ({ ref: {}, key, title: key, missing: false })), panel: [], tile: [], window: [] },
});

function answer(method: string, params: Record<string, unknown>) {
  if (method === "apps.list") {
    return state.failList
      ? { type: "res", id: "1", ok: false, error: { code: "UNAVAILABLE", message: "down" } }
      : { type: "res", id: "1", ok: true, payload: { apps: state.apps } };
  }
  if (method === "apps.placements") return { type: "res", id: "1", ok: true, payload: placed(state.menu) };
  if (method === "apps.place" || method === "apps.unplace") {
    if (state.placeAnswer && method === "apps.place") return { type: "res", id: "1", ok: true, payload: state.placeAnswer };
    const key = (params.ref as { source: string; name: string }).name;
    const full = state.apps.map((app) => app as { key: string; ref: { name: string } }).find((app) => app.ref.name === key)?.key ?? key;
    state.menu = method === "apps.place" ? [...state.menu, full] : state.menu.filter((entry) => entry !== full);
    return { type: "res", id: "1", ok: true, payload: { ok: true, ...placed(state.menu) } };
  }
  return { type: "res", id: "1", ok: false, error: { code: "INVALID_REQUEST", message: `no ${method}` } };
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/apps"]}>
        <Apps />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const row = (key: string) => {
  const found = document.querySelector<HTMLElement>(`[data-app="${key}"]`);
  if (!found) throw new Error(`no row ${key}`);
  return found;
};

/** The queries for one app's row, once its title is on the page (the list draws with the menu already read). */
async function rowOf(key: string, title: string) {
  await screen.findByText(title);
  return within(row(key));
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.allProjects = false;
  state.status = "connected";
  state.apps = [arcApp("arc-live", "Live arc"), projectApp("project-a", "standup", "Standup"), brokenApp("project-a", "oops", ["app.json is missing"])];
  state.menu = [];
  state.failList = false;
  state.placeAnswer = null;
  state.toastError.mockReset();
  handlers.clear();
  gateway.request.mockReset().mockImplementation(async (method: string, params: Record<string, unknown>) => answer(method, params));
  gateway.on.mockReset().mockImplementation((event: string, handler: (payload: unknown) => void) => {
    handlers.set(event, handler);
    return () => handlers.delete(event);
  });
});
afterEach(cleanup);

describe("the Apps page list", () => {
  it("draws Arc's own apps and the project's, each saying where it comes from, in the order the runtime answers", async () => {
    mount();
    expect(await screen.findByText("Live arc")).toBeTruthy();
    const keys = [...document.querySelectorAll("[data-app]")].map((el) => el.getAttribute("data-app"));
    expect(keys).toEqual(["arc/arc-live", "project/project-a/standup", "project/project-a/oops"]);
    expect(within(row("arc/arc-live")).getByText("Arc's own")).toBeTruthy();
    expect(within(row("project/project-a/standup")).getByText("Project: Alpha Project")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Apps (3)");
  });

  it("reads Arc's own apps and the project on screen, or every project in All projects", async () => {
    mount();
    await screen.findByText("Live arc");
    expect(gateway.request).toHaveBeenCalledWith("apps.list", { projectIds: ["project-a"] });
    cleanup();
    gateway.request.mockClear();
    state.allProjects = true;
    mount();
    await screen.findByText("Live arc");
    expect(gateway.request).toHaveBeenCalledWith("apps.list", { projectIds: ["project-a", "project-b"] });
  });

  it("gives an Arc app that opens as a page an Open link to its page", async () => {
    mount();
    const link = (await rowOf("arc/arc-live", "Live arc")).getByRole("link", { name: "Open Live arc" });
    expect(link.getAttribute("href")).toBe("/apps/arc/arc-live");
  });

  it("gives a project's app that opens as a page Open to its own project's page and the switch, with no approval step (A-1126-04)", async () => {
    const P = "aaaaaaaa-0000-4000-8000-00000000000a";
    state.apps = [{ ...projectApp(P, "arc-live", "Their live arc"), manifest: manifest("arc-live", "Their live arc", ["page", "panel"]) }];
    mount();
    const mine = await rowOf(`project/${P}/arc-live`, "Their live arc");
    expect(mine.getByRole("link", { name: "Open Their live arc" }).getAttribute("href")).toBe(`/apps/project/${P}/arc-live`);
    expect(mine.queryByText(/approv/i)).toBeNull();
    // Live arc's pane choice is Arc's own app's: a project's app of the same name is another app.
    expect(mine.queryByText(/in the side panel/i)).toBeNull();
    const toggle = mine.getByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.place", { ref: { source: "project", projectId: P, name: "arc-live" }, place: "page" }),
    );
  });

  it("shows an app that does not read with its problems and nothing to open or switch", async () => {
    mount();
    const broken = await rowOf("project/project-a/oops", "oops");
    expect(broken.getByText(/cannot open because it has a problem/i)).toBeTruthy();
    expect(broken.getByText("app.json is missing")).toBeTruthy();
    expect(broken.queryByRole("link")).toBeNull();
    expect(broken.queryByRole("switch")).toBeNull();
  });

  it("gives an Arc app that does not list page neither Open nor a switch", async () => {
    state.apps = [arcApp("ticker", "Ticker", ["tile"])];
    mount();
    const ticker = await rowOf("arc/ticker", "Ticker");
    expect(ticker.getByText(/not made to open as a page/i)).toBeTruthy();
    expect(ticker.queryByRole("link")).toBeNull();
    expect(ticker.queryByRole("switch")).toBeNull();
  });

  it("says how to get an app when there are none", async () => {
    state.apps = [];
    mount();
    expect(await screen.findByText("No apps yet")).toBeTruthy();
    expect(screen.getByText(/ask your agent to make an app/i)).toBeTruthy();
  });

  it("says the list could not load, and reads it again on Try again", async () => {
    state.failList = true;
    mount();
    const retry = await screen.findByRole("button", { name: "Try again" });
    state.failList = false;
    fireEvent.click(retry);
    expect(await screen.findByText("Live arc")).toBeTruthy();
  });
});

describe("the On the menu switch", () => {
  it("shows which apps are on the menu", async () => {
    state.menu = ["arc/arc-live"];
    mount();
    const toggle = (await rowOf("arc/arc-live", "Live arc")).getByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("puts the app on the menu with apps.place for the page place, naming the app's ref", async () => {
    mount();
    const toggle = (await rowOf("arc/arc-live", "Live arc")).getByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.place", { ref: { source: "arc", name: "arc-live" }, place: "page" }),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });

  it("takes the app off the menu with apps.unplace for the page place only", async () => {
    state.menu = ["arc/arc-live"];
    mount();
    const toggle = (await rowOf("arc/arc-live", "Live arc")).getByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(gateway.request).toHaveBeenCalledWith("apps.unplace", { ref: { source: "arc", name: "arc-live" }, place: "page" }),
    );
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });

  it("puts the switch back and says why when the runtime refuses", async () => {
    state.placeAnswer = { ok: false, code: "place_full", message: "At most 20 apps fit in one place; take one out first." };
    mount();
    const toggle = (await rowOf("arc/arc-live", "Live arc")).getByRole("switch");
    fireEvent.click(toggle);
    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("At most 20 apps fit in one place; take one out first."));
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
  });
});

describe("the list reads again when the apps change", () => {
  it("shows an app an agent added once apps.changed arrives", async () => {
    mount();
    await screen.findByText("Live arc");
    expect(screen.queryByText("Fresh")).toBeNull();
    state.apps = [...state.apps, arcApp("fresh", "Fresh")];
    await act(async () => {
      handlers.get("apps.changed")?.({ rev: 2 });
    });
    expect(await screen.findByText("Fresh")).toBeTruthy();
  });

  it("shows an app another session put on the menu", async () => {
    mount();
    const toggle = (await rowOf("arc/arc-live", "Live arc")).getByRole("switch");
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("false"));
    state.menu = ["arc/arc-live"];
    await act(async () => {
      handlers.get("apps.changed")?.({ rev: 3 });
    });
    await waitFor(() => expect(toggle.getAttribute("aria-checked")).toBe("true"));
  });
});
