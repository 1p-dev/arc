/** @vitest-environment jsdom */

import type { ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Admin section hubs (operator, 2026-11-15: option A for each section,
 * option C for the Overview). The Admin tree is the one source: each group owns
 * its hub's path and summary and marks its most-used pages, and the hub pages,
 * the Overview and the rail all read it. A live hint appears only where there
 * is real data, and says nothing when nothing waits.
 */

type Answer = { ok: boolean; payload?: unknown; error?: unknown };
const state = vi.hoisted(() => ({
  status: "connected" as string,
  request: async (_method: string, _params?: Record<string, unknown>): Promise<Answer> => ({ ok: true, payload: {} }),
  health: null as null | { updatedAt: number; issues: unknown[] },
  resources: null as unknown,
  asked: [] as string[],
  /** The gated Admin tree, when a test wants one of its own. */
  tree: null as null | import("@/components/nav/nav-tree").NavNode[],
}));
const gateway = vi.hoisted(() => ({
  request: (method: string, params?: Record<string, unknown>) => {
    state.asked.push(method);
    return state.request(method, params);
  },
  on: () => () => {},
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: state.status, error: null }),
  useServerInfo: () => ({ version: "4.0.30", host: "mai", connId: "c1" }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderHealth: () => ({ data: state.health, loading: false, refetch: () => {} }),
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => ({ data: state.resources, loading: false, error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, allProjects: false }),
}));
vi.mock("@/components/nav/use-admin-nav-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/nav/use-admin-nav-tree")>();
  return { useAdminNavTree: () => state.tree ?? actual.useAdminNavTree() };
});
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({
  usePromptCaptureEnabled: () => ({ enabled: false }),
}));

import { adminSections, overviewSectionPages, sectionPages } from "@/components/nav/admin-sections";
import { ADMIN_NAV } from "@/components/nav/nav-tree";
import { DevModeProvider } from "@/contexts/DevModeContext";
import { isAdminPath } from "@/lib/admin-routes";
import { LEGACY_ROUTE_MAP } from "@/lib/legacy-routes";
import AdminOverview from "@/pages/admin/AdminOverview";
import AdminSectionHub from "@/pages/admin/AdminSectionHub";

/** The runtime's answers: nothing waiting unless a test says otherwise. */
function answer(overrides: Record<string, Answer | Error> = {}) {
  state.request = async (method: string) => {
    const override = overrides[method];
    if (override instanceof Error) throw override;
    if (override) return override;
    if (method === "a2a.pair.list") return { ok: true, payload: { requests: [], peers: [], publications: [] } };
    if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
    if (method === "device.pair.list") return { ok: true, payload: { paired: [], pending: [] } };
    if (method === "platform.versions") return { ok: true, payload: { gateway: "4.0.31" } };
    return { ok: true, payload: {} };
  };
}

function renderAt(path: string, page: ReactElement) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <DevModeProvider>{page}</DevModeProvider>
    </MemoryRouter>,
  );
}

const SECTIONS = adminSections(ADMIN_NAV);
const tiles = () => [...document.querySelectorAll("[data-admin-hub-tile]")].map((el) => el.getAttribute("data-admin-hub-tile"));

beforeEach(() => {
  state.status = "connected";
  state.health = null;
  state.resources = null;
  state.asked = [];
  state.tree = null;
  document.cookie = "aa-dev-mode=0; path=/";
  answer();
});
afterEach(cleanup);

describe("the Admin tree as the one source for the hubs", () => {
  it("gives every section a hub page of its own under /admin, with a summary", () => {
    expect(SECTIONS.map((section) => [section.label, section.to])).toEqual([
      ["AI Providers", "/admin/ai-providers"],
      ["Communications", "/admin/communications"],
      ["Memory", "/admin/memory"],
      ["Security", "/admin/security"],
      ["Developer", "/admin/developer"],
      ["Installation", "/admin/installation"],
    ]);
    for (const section of SECTIONS) {
      expect(isAdminPath(section.to!)).toBe(true);
      expect(section.summary, section.label).toMatch(/\.$/);
    }
  });

  it("keeps each hub's path clear of every page's path and every old path", () => {
    const pages = ADMIN_NAV.flatMap((node) => [node, ...(node.children ?? [])]).filter((node) => !node.children);
    const legacy = LEGACY_ROUTE_MAP.map(([from]) => from);
    for (const section of SECTIONS) {
      expect(pages.map((page) => page.to)).not.toContain(section.to);
      expect(legacy).not.toContain(section.to);
    }
  });

  it("marks the mockups' most-used pages, each with a tile line", () => {
    expect(Object.fromEntries(SECTIONS.map((section) => [section.label, sectionPages(section).common.map((page) => page.label)]))).toEqual({
      Installation: ["Resources", "Runtime", "Usage"],
      "AI Providers": ["Accounts & Pools", "Routing & Models"],
      Communications: ["Sharing", "Connections", "Phone lines"],
      Security: ["Vault", "Devices"],
      Memory: ["Engram", "Memory Accounts", "Skills"],
      Developer: [],
    });
    for (const page of SECTIONS.flatMap((section) => sectionPages(section).common)) {
      expect(page.tileLine, page.label).toBeTruthy();
      expect(page.tileLine!.length, page.label).toBeLessThan(page.description!.length);
    }
  });
});

describe("a section's hub page", () => {
  it("shows the section's name and summary, its most-used pages as tiles, then only the other pages, under More in it", () => {
    // Frank, 2026-11-15: the list under the tiles is the pages that are not tiles, never "all pages".
    for (const section of SECTIONS.filter((node) => node.key !== "admin-developer")) {
      renderAt(section.to!, <AdminSectionHub route={section.to!} />);
      expect(screen.getByRole("heading", { level: 1, name: section.label })).toBeInTheDocument();
      expect(screen.getByText(section.summary!)).toBeInTheDocument();
      expect(screen.getByRole("link", { name: "Admin" })).toHaveAttribute("href", "/admin");
      const { common, rest } = sectionPages(section);
      expect(tiles()).toEqual(common.map((page) => page.key));
      expect(screen.queryByText(/^All .* pages$/)).toBeNull();
      const list = screen.getByRole("list", { name: `More in ${section.label}` });
      const shown = rest.filter((page) => !page.gate);
      expect(within(list).getAllByRole("link").map((row) => row.getAttribute("href"))).toEqual(shown.map((page) => page.to));
      for (const page of shown) expect(within(list).getByText(page.description!)).toBeInTheDocument();
      for (const page of common) expect(within(list).queryByText(page.description!)).toBeNull();
      cleanup();
    }
  });

  it("has no list when every page of a section is a tile", () => {
    const security = ADMIN_NAV.find((node) => node.key === "admin-security")!;
    state.tree = [{ ...security, children: security.children!.filter((page) => page.common) }];
    renderAt("/admin/security", <AdminSectionHub route="/admin/security" />);
    expect(tiles()).toEqual(["admin-vault", "admin-devices"]);
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/^More in/)).toBeNull();
  });

  it("says how to reveal a section whose pages are all gated off, and lists them once Advanced is on", () => {
    renderAt("/admin/developer", <AdminSectionHub route="/admin/developer" />);
    expect(screen.getByRole("heading", { level: 1, name: "Developer" })).toBeInTheDocument();
    expect(screen.getByText("No Developer pages here yet")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Runtime" })).toHaveAttribute("href", "/admin/gateway");
    cleanup();
    document.cookie = "aa-dev-mode=1; path=/";
    renderAt("/admin/developer", <AdminSectionHub route="/admin/developer" />);
    // No tiles, so its list is every page, under a plain title.
    const list = screen.getByRole("list", { name: "Pages" });
    expect(within(list).getAllByRole("link").map((row) => row.textContent)).toEqual([
      expect.stringContaining("System Logs"),
      expect.stringContaining("Voice Harness"),
    ]);
  });
});

describe("the tiles' live hints", () => {
  it("count Sharing's requests to answer: incoming pairing codes and pending join requests, not this side's own", async () => {
    answer({
      "a2a.pair.list": {
        ok: true,
        payload: { requests: [{ requestId: "p1", holdsCode: false }, { requestId: "p2", holdsCode: true }], peers: [], publications: [] },
      },
      "shares.requests.list": {
        ok: true,
        payload: { ok: true, requests: [{ requestId: "r1", shareId: "s1", state: "pending" }, { requestId: "r2", shareId: "s1", state: "refused" }] },
      },
    });
    renderAt("/admin/communications", <AdminSectionHub route="/admin/communications" />);
    const sharing = document.querySelector('[data-admin-hub-tile="admin-agent-connections"]') as HTMLElement;
    expect(await within(sharing).findByText("2 requests to answer")).toHaveAttribute("data-tile-hint", "warn");
  });

  it("say nothing when nothing waits, and a quiet line when the read fails", async () => {
    renderAt("/admin/security", <AdminSectionHub route="/admin/security" />);
    await waitFor(() => expect(state.asked).toContain("device.pair.list"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.querySelector('[data-admin-hub-tile="admin-devices"] [data-tile-hint]')).toBeNull();
    cleanup();
    answer({ "device.pair.list": new Error("lost") });
    renderAt("/admin/security", <AdminSectionHub route="/admin/security" />);
    expect(await screen.findByText("Could not check for pairing requests")).toHaveAttribute("data-tile-hint", "unknown");
    cleanup();
    answer({ "device.pair.list": { ok: true, payload: { paired: [], pending: [{ requestId: "d1" }] } } });
    renderAt("/admin/security", <AdminSectionHub route="/admin/security" />);
    expect(await screen.findByText("1 pairing request")).toBeInTheDocument();
  });

  it("ask nothing while the runtime is not connected", async () => {
    state.status = "disconnected";
    renderAt("/admin/communications", <AdminSectionHub route="/admin/communications" />);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(state.asked).toEqual([]);
    expect(document.querySelector("[data-tile-hint]")).toBeNull();
  });

  it("count the accounts signed out, from the runtime's provider health", () => {
    state.health = {
      updatedAt: 1,
      issues: [
        { profileId: "anthropic:work", provider: "anthropic", source: "oauth_refresh", credentialType: "oauth", reason: "auth" },
        { profileId: "openai:key", provider: "openai", source: "router", credentialType: "api_key", reason: "rate_limit" },
      ],
    };
    renderAt("/admin/ai-providers", <AdminSectionHub route="/admin/ai-providers" />);
    expect(screen.getByText("1 account signed out")).toHaveAttribute("data-tile-hint", "warn");
  });

  it("give Resources the runtime's own pressure verdict, and nothing while the reading is stale", () => {
    state.resources = { available: true, stale: false, snapshot: { state: "ok" } };
    renderAt("/admin/installation", <AdminSectionHub route="/admin/installation" />);
    expect(screen.getByText("Healthy")).toHaveAttribute("data-tile-hint", "ok");
    cleanup();
    state.resources = { available: true, stale: true, snapshot: { state: "ok" } };
    renderAt("/admin/installation", <AdminSectionHub route="/admin/installation" />);
    expect(screen.queryByText("Healthy")).toBeNull();
  });
});

describe("the Admin Overview", () => {
  it("shows the sections in the menu's order, with Runtime the first tile of Installation", () => {
    // Frank, 2026-11-16: "adjust the admin overview page with our new order". The Overview keeps no order of its own.
    document.cookie = "aa-dev-mode=1; path=/";
    renderAt("/admin", <AdminOverview />);
    const panels = [...document.querySelectorAll("[data-admin-overview-section]")] as HTMLElement[];
    expect(panels.map((panel) => panel.getAttribute("data-admin-overview-section"))).toEqual([
      "admin-models", "admin-connections", "admin-memory", "admin-security", "admin-developer", "admin-instance",
    ]);
    expect(panels.map((panel) => panel.getAttribute("data-admin-overview-section"))).toEqual(SECTIONS.map((section) => section.key));
    const installation = panels[5];
    expect([...installation.querySelectorAll("[data-admin-hub-tile]")].map((el) => el.getAttribute("data-admin-hub-tile"))).toEqual([
      "admin-maintenance", "admin-resources", "admin-usage",
    ]);
    // Operator, 2026-11-16: Communications and Memory under AI Providers, and Installation at the end.
    expect(SECTIONS.map((section) => section.key)).toEqual([
      "admin-models", "admin-connections", "admin-memory", "admin-security", "admin-developer", "admin-instance",
    ]);
    const installationSection = SECTIONS.find((section) => section.key === "admin-instance")!;
    expect(sectionPages(installationSection).common.map((page) => page.key)).toEqual(["admin-resources", "admin-maintenance", "admin-usage"]);
  });

  it("heads the page with the installation's name, the runtime's state and its version", async () => {
    renderAt("/admin", <AdminOverview />);
    const strip = document.querySelector("[data-admin-overview-strip]") as HTMLElement;
    expect(within(strip).getByText("Connected")).toBeInTheDocument();
    expect(await within(strip).findByText("4.0.31")).toBeInTheDocument();
  });

  it("says when the version could not be read, with Try again", async () => {
    answer({ "platform.versions": new Error("lost") });
    renderAt("/admin", <AdminOverview />);
    expect(await screen.findByText("Could not read it")).toBeInTheDocument();
    answer();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("4.0.31")).toBeInTheDocument();
  });

  it("says the runtime is not connected, and asks for no version", () => {
    state.status = "disconnected";
    renderAt("/admin", <AdminOverview />);
    expect(screen.getByText("Not connected")).toBeInTheDocument();
    expect(screen.getByText("Shown once the runtime connects")).toBeInTheDocument();
  });

  it("shows every section as a panel: its title links to its hub, its tiles, then More in it for the rest", () => {
    renderAt("/admin", <AdminOverview />);
    const panels = [...document.querySelectorAll("[data-admin-overview-section]")] as HTMLElement[];
    // Developer's pages are all behind Advanced, so its panel is not shown.
    expect(panels.length).toBe(5);
    for (const panel of panels) {
      const section = SECTIONS.find((node) => node.key === panel.getAttribute("data-admin-overview-section"))!;
      const { common, rest } = overviewSectionPages(section);
      expect(within(panel).getByRole("heading", { level: 2, name: section.label }).querySelector("a")).toHaveAttribute("href", section.to);
      expect([...panel.querySelectorAll("[data-admin-hub-tile]")].map((el) => el.getAttribute("data-admin-hub-tile"))).toEqual(common.map((page) => page.key));
      const more = within(panel).getByRole("list", { name: `More in ${section.label}` });
      expect(within(more).getAllByRole("link").map((row) => row.getAttribute("href"))).toEqual(
        rest.filter((page) => !page.gate).map((page) => page.to),
      );
    }
  });
});
