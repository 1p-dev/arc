/** @vitest-environment jsdom */

/**
 * The Backups page's places: Backup at the bare path, Restore at /restore,
 * Log at /log, Import chosen items at /restore/chosen, each "..." section at
 * its slug (Project Bundle moved to /projects), and the old Import tab's paths
 * and the old audit log's, which are in shipped skills and in links agents
 * have already written, landing on Restore and Log. The "..." menu is the
 * site's RowActionsDropdown, a bottom sheet on a phone, with the way back to
 * the tabs first; an open section shows as its own tab.
 *
 * Old paths are assembled from fragments on purpose: a repo-wide rewrite of
 * the old slug must not be able to rewrite the assertion that it still works.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminRouteForLegacyPath } from "@/lib/legacy-routes";
import { tabRoutePath } from "@/lib/tab-routes";
import {
  BACKUPS_BASE_PATH,
  BACKUPS_ROUTE_SLUGS,
  CHOSEN_ITEMS_PATH,
  type BackupsRoute,
} from "@/pages/backups/sections";
import { fakeGateway, installBlobReaders } from "./backup-fixtures";

const state = vi.hoisted(() => ({
  gateway: null as unknown as ReturnType<typeof import("./backup-fixtures").fakeGateway>,
  mobile: false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: () => undefined }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => state.mobile }));
vi.mock("@/hooks/use-surface", () => ({
  useSurface: () => ({
    surface: state.mobile ? "mobile" : "desktop",
    desktop: !state.mobile,
    mobile: state.mobile,
    sidekickPanel: false,
  }),
}));
vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ projects: [{ id: "p1", name: "Project One" }], selectedProjectId: "p1", pinnedProjectIds: new Set() }),
}));
vi.mock("@/hooks/useRecentProjects", () => ({ useRecentProjects: () => new Map() }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));

import Backups from "@/pages/Backups";

const OLD_IMPORT = `/admin/backups/${"im"}port`;
const OLD_IMPORTS = `${OLD_IMPORT}${"s"}`;
const OLD_AUDIT = `/admin/backups/${"au"}dit`;

function LegacyRedirect() {
  const location = useLocation();
  const target = adminRouteForLegacyPath(location.pathname);
  return target ? <Navigate to={`${target}${location.search}`} replace /> : <div>not found</div>;
}

function Where() {
  const location = useLocation();
  return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
}

/** The Backups routes exactly as App.tsx declares them, plus the legacy redirects. */
function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/admin/backups" element={<Backups />} />
        <Route path="/admin/backups/:tab" element={<Backups />} />
        <Route path="/admin/backups/restore/chosen" element={<Backups />} />
        <Route path={OLD_IMPORT} element={<LegacyRedirect />} />
        <Route path={OLD_AUDIT} element={<LegacyRedirect />} />
        <Route path={OLD_IMPORTS} element={<LegacyRedirect />} />
      </Routes>
      <Where />
    </MemoryRouter>,
  );
}

beforeAll(() => installBlobReaders());

beforeEach(() => {
  state.mobile = false;
  state.gateway = fakeGateway({
    "backup.export.estimate": () => ({
      state: "ready",
      counts: { chat: 5 },
      bytes: 100,
      archiveBytes: 4.2e9,
      partCount: 9,
      freeBytes: 20 * 1024 ** 3,
      mode: "wholeSet",
      fits: true,
    }),
    "backup.export.list": () => ({ items: [], nextCursor: null, total: 0 }),
    "backup.export.counts": () => ({ counts: {} }),
    "backup.export.candidates": () => ({ items: [], nextCursor: null, total: 0 }),
    "backup.audit.list": () => ({ items: [], nextCursor: null, total: 0 }),
  });
});

function heading() {
  return screen.getByRole("heading", { level: 1 });
}

describe("Backups routes", () => {
  it("puts Backup at the bare path, Restore at /restore and each section at its slug", () => {
    const path = (route: BackupsRoute) => tabRoutePath<BackupsRoute>(BACKUPS_BASE_PATH, "backup", route, BACKUPS_ROUTE_SLUGS);
    expect(path("backup")).toBe("/admin/backups");
    expect(path("restore")).toBe("/admin/backups/restore");
    expect(path("projects")).toBe("/admin/backups/projects");
    expect(path("flowsJobs")).toBe("/admin/backups/flows-jobs");
    expect(path("memorySpaces")).toBe("/admin/backups/memory-spaces");
    expect(path("scheduledTasks")).toBe("/admin/backups/scheduled-tasks");
    expect(path("log")).toBe("/admin/backups/log");
    expect(CHOSEN_ITEMS_PATH).toBe("/admin/backups/restore/chosen");
  });

  it("sends the old Import tab's paths to Restore, keeping the query", () => {
    expect(adminRouteForLegacyPath(OLD_IMPORT)).toBe("/admin/backups/restore");
    expect(adminRouteForLegacyPath(OLD_IMPORTS)).toBe("/admin/backups/restore");
    expect(adminRouteForLegacyPath("/backups")).toBe("/admin/backups");
    expect(adminRouteForLegacyPath(OLD_AUDIT)).toBe("/admin/backups/log");
  });

  it("puts Log in the tab bar beside Backup and Restore, and lands the old audit log link on it", async () => {
    renderAt(OLD_AUDIT);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/admin\/backups\/log$/));
    expect(heading()).toHaveTextContent("Log");
    const tabs = screen.getAllByRole("button").filter((button) => ["Backup", "Restore", "Log"].includes(button.textContent ?? ""));
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Backup", "Restore", "Log"]);
    expect(screen.getByRole("button", { name: "Log" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByText(/Every backup, restore, move and delete is recorded here/)).toBeInTheDocument();
    // The log is a tab, not a section: no way-back link, and not in the "..." menu.
    expect(screen.queryByRole("link", { name: "Back up or restore everything" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Backup" }));
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/admin\/backups$/);
  });

  it("declares Import chosen items as a route in App.tsx", () => {
    const app = readFileSync(resolve(__dirname, "../App.tsx"), "utf8");
    expect(app).toContain('path="/admin/backups/restore/chosen"');
    expect(app).toContain('path="/admin/backups/:tab"');
  });

  it("opens on the Backup tab", async () => {
    renderAt("/admin/backups");
    expect(heading()).toHaveTextContent("Backup");
    expect(screen.getByRole("button", { name: "Backup" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Restore" })).not.toHaveAttribute("aria-current");
    // It opens on Back up now and its two choices; each way's controls wait until one is chosen.
    expect(screen.getByRole("heading", { name: "Back up now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Download a backup/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Move to another Player One/ })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Past backups" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Download a backup/ }));
    await waitFor(() => expect(screen.getByText(/Download size: about 4\.20 GB in 9 parts/)).toBeInTheDocument());
  });

  it("switches to Restore and back with the tab strip, each a real URL", () => {
    renderAt("/admin/backups");
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore");
    expect(heading()).toHaveTextContent("Restore");
    expect(screen.getByRole("button", { name: "Choose files" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Backup" }));
    expect(screen.getByTestId("where")).toHaveTextContent(/^\/admin\/backups$/);
  });

  it("puts Project Bundle at /projects, shown in the tab bar beside the tabs that lead back", () => {
    renderAt("/admin/backups/projects");
    expect(heading()).toHaveTextContent("Projects");
    expect(screen.getByRole("button", { name: "Create Project bundle" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back up or restore everything" })).toHaveAttribute("href", "/admin/backups");
    expect(screen.getByRole("button", { name: "Backup" })).not.toHaveAttribute("aria-current");
    // The open section is a tab of its own, the current one, after Backup, Restore and Log.
    const section = screen.getByRole("button", { name: "Projects" });
    expect(section).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Log" }).compareDocumentPosition(section) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore");
    // Back on a tab, the section's own tab goes.
    expect(screen.queryByRole("button", { name: "Projects" })).not.toBeInTheDocument();
  });

  it("lands an old Import link on Restore", async () => {
    renderAt(`${OLD_IMPORTS}?import=imp7`);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore?import=imp7"));
  });

  it("opens Import chosen items inside Restore", () => {
    renderAt("/admin/backups/restore/chosen");
    expect(heading()).toHaveTextContent("Import chosen items");
    expect(screen.getByRole("button", { name: "Restore" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name: "Choose a backup to import from" })).toBeInTheDocument();
  });

  it("lists the sections in the ... menu, in order, and each goes to its slug", async () => {
    renderAt("/admin/backups");
    const trigger = screen.getByRole("button", { name: "More backup sections" });
    // The keyboard path: Enter on the trigger opens the menu.
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      await Promise.resolve();
    });
    const menu = await screen.findByRole("menu");
    const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual([
      "Back up or restore everything",
      "Projects",
      "Agents",
      "Skills",
      "Flows and Jobs",
      "Workspaces",
      "Memory Spaces",
      "Scheduled Tasks",
      "Contacts",
      "Chats",
      "Import chosen items",
    ]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Memory Spaces" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/memory-spaces"));
    expect(heading()).toHaveTextContent("Memory Spaces");
  });

  it("leads back from a section to the whole page with the menu's first entry, set apart from the sections", async () => {
    renderAt("/admin/backups/agents");
    const trigger = screen.getByRole("button", { name: "More backup sections" });
    await act(async () => {
      fireEvent.keyDown(trigger, { key: "Enter" });
      await Promise.resolve();
    });
    const menu = await screen.findByRole("menu");
    const back = within(menu).getAllByRole("menuitem")[0];
    expect(back).toHaveTextContent("Back up or restore everything");
    // A separator stands between it and the first section.
    const rows = Array.from(menu.querySelectorAll('[role="menuitem"], [role="separator"]'));
    expect(rows[1]?.getAttribute("role")).toBe("separator");
    expect(rows[2]).toHaveTextContent("Projects");
    fireEvent.click(back);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent(/^\/admin\/backups$/));
    expect(screen.getByRole("heading", { name: "Back up now" })).toBeInTheDocument();
  });

  it("opens the ... menu as a bottom sheet on a phone", async () => {
    state.mobile = true;
    renderAt("/admin/backups");
    fireEvent.click(screen.getByRole("button", { name: "More backup sections" }));
    const sheet = await screen.findByRole("menu", { name: "Backup sections" });
    expect(within(sheet).getByRole("menuitem", { name: "Import chosen items" }).className).toContain("min-h-11");
    fireEvent.click(within(sheet).getByRole("menuitem", { name: "Import chosen items" }));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/admin/backups/restore/chosen"));
  });
});
