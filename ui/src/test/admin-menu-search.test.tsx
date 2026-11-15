/** @vitest-environment jsdom */

import type { ReactElement } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Admin search at the top of the Overview and every hub page (operator,
 * 2026-11-15): one field over every section's pages, from the menu's own gated
 * tree, results as you type with their section and line, the arrow keys and
 * Enter or a click to open one, Escape to clear, Ctrl K to reach it, and never
 * the caret on arrival.
 */

const state = vi.hoisted(() => ({
  tree: null as null | import("@/components/nav/nav-tree").NavNode[],
}));
const gateway = vi.hoisted(() => ({
  request: async (method: string) => {
    if (method === "a2a.pair.list") return { ok: true, payload: { requests: [], peers: [], publications: [] } };
    if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
    if (method === "device.pair.list") return { ok: true, payload: { paired: [], pending: [] } };
    return { ok: true, payload: {} };
  },
  on: () => () => {},
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useServerInfo: () => ({ version: "4.0.30", host: "test", connId: "c1" }),
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderHealth: () => ({ data: null, loading: false, refetch: () => {} }),
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => ({ data: null, loading: false, error: null }),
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

import { ADMIN_NAV, filterNavTree } from "@/components/nav/nav-tree";
import { SHELL_SEARCH_TARGET_ATTR, useShellSearch } from "@/components/shell/useShellSearch";
import { DevModeProvider } from "@/contexts/DevModeContext";
import AdminOverview from "@/pages/admin/AdminOverview";
import AdminSectionHub from "@/pages/admin/AdminSectionHub";
import { ADMIN_SEARCH_PLACEHOLDER } from "@/pages/admin/hub/AdminMenuSearch";

const GATES = { projects: true, concreteProject: true, development: false, promptCapture: false };

function Where() {
  const location = useLocation();
  return <p data-testid="where">{location.pathname}</p>;
}

/** Ctrl K is the shell's (useShellSearch, mounted once by Layout); mounted here the same way. */
function ShellKeys() {
  useShellSearch();
  return null;
}

function renderAt(path: string) {
  const page = (element: ReactElement) => (
    <>
      {element}
      <Where />
    </>
  );
  return render(
    <MemoryRouter initialEntries={[path]}>
      <DevModeProvider>
        <ShellKeys />
        <Routes>
          <Route path="/admin" element={page(<AdminOverview />)} />
          <Route path="/admin/communications" element={page(<AdminSectionHub route="/admin/communications" />)} />
          <Route path="*" element={<Where />} />
        </Routes>
      </DevModeProvider>
    </MemoryRouter>,
  );
}

const field = () => screen.getByPlaceholderText(ADMIN_SEARCH_PLACEHOLDER) as HTMLInputElement;
const results = () => [...document.querySelectorAll("[data-admin-search-result]")].map((el) => el.getAttribute("data-admin-search-result"));
const selected = () => document.querySelector('[data-admin-search-result][aria-selected="true"]')?.getAttribute("data-admin-search-result");
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });

beforeAll(() => {
  // jsdom has no scrollIntoView; cmdk keeps the current result in view with it.
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});
beforeEach(() => {
  state.tree = filterNavTree(ADMIN_NAV, { ...GATES, advanced: false });
});
afterEach(cleanup);

describe("the Admin search", () => {
  it("is at the top of the Overview and a hub, the Ctrl K target, and never takes the caret on arrival", () => {
    for (const path of ["/admin", "/admin/communications"]) {
      renderAt(path);
      const input = field();
      expect(input.hasAttribute(SHELL_SEARCH_TARGET_ATTR)).toBe(true);
      expect(input.getAttribute("role")).toBe("combobox");
      expect(input.getAttribute("aria-keyshortcuts")).toBe("Control+K Meta+K");
      expect(document.activeElement).not.toBe(input);
      const body = document.querySelector("[data-admin-overview], [data-admin-hub]");
      expect(body?.firstElementChild?.hasAttribute("data-admin-search")).toBe(true);
      cleanup();
    }
  });

  it("Ctrl K puts the caret in it", () => {
    renderAt("/admin/communications");
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(field());
  });

  it("Ctrl K inside the field selects the query rather than moving through the results", async () => {
    renderAt("/admin");
    type("account");
    await waitFor(() => expect(selected()).toBe("admin-providers"));
    const input = field();
    input.focus();
    input.setSelectionRange(7, 7);
    fireEvent.keyDown(input, { key: "k", ctrlKey: true });
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 7]);
    expect(selected()).toBe("admin-providers");
  });

  it("finds pages in every section as you type, with their section and line, in place of the hub's own", async () => {
    renderAt("/admin/communications");
    expect(document.querySelector("[data-admin-hub-tile]")).not.toBeNull();
    type("machine");
    expect(results().slice(0, 3)).toEqual(["admin-instance", "admin-resources", "admin-maintenance"]);
    const runtime = document.querySelector('[data-admin-search-result="admin-maintenance"]');
    expect(runtime?.textContent).toContain("Runtime");
    expect(runtime?.textContent).toContain("Installation");
    expect(runtime?.textContent).toContain("Restart runtime");
    expect(screen.getByRole("status").textContent).toMatch(/Admin pages match/);
    // The hub's tiles step aside while the results show.
    expect(document.querySelector("[data-admin-hub-tile]")?.closest(".hidden")).not.toBeNull();
    await waitFor(() => expect(selected()).toBe("admin-instance"));
  });

  it("the arrow keys move through the results and Enter opens the current one", async () => {
    renderAt("/admin");
    type("account");
    await waitFor(() => expect(selected()).toBe("admin-providers"));
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    await waitFor(() => expect(selected()).toBe(results()[1]));
    const second = results()[1];
    const route = ADMIN_NAV.flatMap((node) => [node, ...(node.children ?? [])]).find((node) => node.key === second)?.to;
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(screen.getByTestId("where").textContent).toBe(route);
  });

  it("a click opens a result", () => {
    renderAt("/admin");
    type("vault");
    fireEvent.click(document.querySelector('[data-admin-search-result="admin-vault"]') as Element);
    expect(screen.getByTestId("where").textContent).toBe("/admin/vault");
  });

  it("Escape clears the query and brings the page back", () => {
    renderAt("/admin");
    type("voice");
    expect(results().length).toBeGreaterThan(0);
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().value).toBe("");
    expect(results()).toEqual([]);
    expect(document.querySelector("[data-admin-overview-strip]")?.closest(".hidden")).toBeNull();
  });

  it("says plainly when nothing matches", () => {
    renderAt("/admin/communications");
    type("zzqxv");
    expect(results()).toEqual([]);
    expect(document.querySelector("[data-admin-search-none]")?.textContent).toBe("No Admin page matches “zzqxv”.");
    expect(screen.getByRole("status").textContent).toBe("No Admin page matches.");
  });

  it("finds only what the menu shows: Advanced's pages once Advanced is on", () => {
    renderAt("/admin");
    type("logs");
    expect(results()).not.toContain("admin-logs");
    cleanup();
    state.tree = filterNavTree(ADMIN_NAV, { ...GATES, advanced: true });
    renderAt("/admin");
    type("logs");
    expect(results()[0]).toBe("admin-logs");
  });
});
