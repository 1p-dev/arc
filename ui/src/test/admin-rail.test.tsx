/** @vitest-environment jsdom */

// The Admin menu's compact form (operator, 2026-11-15): it starts as the icon
// rail until the operator widens it, and that choice wins from then on; the
// rail has one icon per section, and a group's icon opens a menu of its pages.

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AdminSidebar from "@/components/sidebar/AdminSidebar";
import {
  ADMIN_SIDEBAR_COLLAPSED_KEY,
  AdminSidebarProvider,
  readAdminSidebarCollapsed,
} from "@/contexts/AdminSidebarContext";
import { SIDEBAR_HIDDEN_STORAGE_KEY } from "@/contexts/SidebarCollapseContext";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, allProjects: false }),
}));

vi.mock("@/hooks/usePromptCaptureEnabled", () => ({
  usePromptCaptureEnabled: () => ({ enabled: false }),
}));

function renderMenu(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AdminSidebarProvider>
        <AdminSidebar />
      </AdminSidebarProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("the Admin menu's compact default", () => {
  it("starts compact when the browser holds no choice, and leaves the main sidebar's own setting alone", () => {
    expect(readAdminSidebarCollapsed()).toBe(true);
    renderMenu("/admin/accounts");
    expect(screen.getByRole("button", { name: "Expand menu" })).toBeInTheDocument();
    expect(localStorage.getItem(SIDEBAR_HIDDEN_STORAGE_KEY)).toBeNull();
  });

  it("keeps the operator's choice once they widen it", () => {
    renderMenu("/admin/accounts");
    fireEvent.click(screen.getByRole("button", { name: "Expand menu" }));
    expect(localStorage.getItem(ADMIN_SIDEBAR_COLLAPSED_KEY)).toBe("0");
    cleanup();
    renderMenu("/admin/accounts");
    expect(screen.getByRole("button", { name: "Collapse menu" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Accounts" })).toBeInTheDocument();
  });

  it("reads a stored choice either way", () => {
    localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "0");
    expect(readAdminSidebarCollapsed()).toBe(false);
    localStorage.setItem(ADMIN_SIDEBAR_COLLAPSED_KEY, "1");
    expect(readAdminSidebarCollapsed()).toBe(true);
  });
});

describe("the Admin rail", () => {
  it("has one named, titled icon per section, after the way back", () => {
    renderMenu("/admin/accounts");
    const rail = screen.getByRole("navigation", { name: "Admin" });
    const names = [...rail.querySelectorAll("a, button")].map((el) => el.getAttribute("aria-label"));
    expect(names).toEqual(["Return to app", "Overview", "Installation", "AI Providers", "Communications", "Security", "Memory"]);
    for (const el of rail.querySelectorAll("a, button")) expect(el.getAttribute("title")).toBe(el.getAttribute("aria-label"));
    // No page's own row on the rail.
    expect(within(rail).queryByRole("link", { name: "Accounts" })).toBeNull();
  });

  it("marks the section holding the current page, and Overview as the page on /admin", () => {
    renderMenu("/admin/accounts");
    expect(screen.getByRole("button", { name: "AI Providers" })).toHaveAttribute("data-current", "true");
    expect(screen.getByRole("button", { name: "Installation" })).not.toHaveAttribute("data-current");
    cleanup();
    renderMenu("/admin");
    expect(screen.getByRole("link", { name: "Overview" })).toHaveAttribute("aria-current", "page");
  });

  it("opens a group's pages from the keyboard, with the current page marked, and closes back to its icon", async () => {
    renderMenu("/admin/accounts");
    const providers = screen.getByRole("button", { name: "AI Providers" });
    providers.focus();
    await act(async () => {
      fireEvent.keyDown(providers, { key: "Enter" });
    });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("AI Providers")).toBeInTheDocument();
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => item.textContent?.trim())).toEqual([
      "Accounts", "Agent Models", "Decision Models", "Image Models", "Embedding Models", "Voice Models", "LLM Endpoints",
    ]);
    expect(items[0]).toHaveAttribute("aria-current", "page");
    expect(items[0]).toHaveAttribute("href", "/admin/accounts");
    await act(async () => {
      fireEvent.keyDown(menu, { key: "Escape" });
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
