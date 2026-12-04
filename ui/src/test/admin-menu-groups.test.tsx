/** @vitest-environment jsdom */

// The Admin menu's groups (operator, 2026-11-15): Installation and AI
// Providers start open and the rest closed; the group holding the current page
// opens; and a choice the operator made in this browser wins over the
// default. The current page shows in its label alone: no row has a fill.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import AdminSidebar from "@/components/sidebar/AdminSidebar";
import {
  ADMIN_MENU_GROUPS_KEY,
  parseAdminGroupChoices,
} from "@/components/sidebar/admin-menu-groups";

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: true, ready: true, allProjects: false }),
}));

vi.mock("@/hooks/usePromptCaptureEnabled", () => ({
  usePromptCaptureEnabled: () => ({ enabled: false }),
}));

let goTo: (path: string) => void = () => {};
function Navigator() {
  const navigate = useNavigate();
  goTo = navigate;
  return null;
}

function renderMenu(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Navigator />
      <AdminSidebar />
    </MemoryRouter>,
  );
}

/** Each group's name and whether it is open, from the chevron beside its heading ("Security pages"). */
function groups(): Record<string, boolean> {
  return Object.fromEntries(
    screen
      .getAllByRole("button")
      .filter((button) => button.hasAttribute("data-sidebar-navigation-parent-key"))
      .map((button) => [
        (button.getAttribute("aria-label") ?? "").replace(/ pages$/, ""),
        button.getAttribute("aria-expanded") === "true",
      ]),
  );
}

const DEFAULTS = { Installation: true, "AI Providers": true, Communications: false, Security: false, Memory: false };

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe("the Admin menu's groups", () => {
  it("open Installation and AI Providers by default and close the rest", () => {
    renderMenu("/admin");
    expect(groups()).toEqual(DEFAULTS);
  });

  it("open the group holding the current page, without storing it", () => {
    renderMenu("/admin/mcp");
    expect(groups()).toEqual({ ...DEFAULTS, Communications: true });
    expect(screen.getByRole("link", { name: "MCP" })).toBeInTheDocument();
    expect(localStorage.getItem(ADMIN_MENU_GROUPS_KEY)).toBeNull();
  });

  it("open the current page's group when the page changes, and keep the last one open", () => {
    renderMenu("/admin");
    act(() => goTo("/admin/vault"));
    expect(groups()).toMatchObject({ Security: true, Communications: false });
    act(() => goTo("/admin/engram"));
    expect(groups()).toMatchObject({ Security: true, Memory: true });
  });

  it("let a stored choice win over the default", () => {
    localStorage.setItem(ADMIN_MENU_GROUPS_KEY, JSON.stringify({ "admin-instance": false, "admin-security": true }));
    renderMenu("/admin");
    expect(groups()).toEqual({ ...DEFAULTS, Installation: false, Security: true });
  });

  it("read an earlier build's list of closed groups as closes", () => {
    localStorage.setItem(ADMIN_MENU_GROUPS_KEY, JSON.stringify(["admin-models"]));
    renderMenu("/admin");
    expect(groups()).toEqual({ ...DEFAULTS, "AI Providers": false });
  });

  it("store the operator's press, open or closed, and close the current page's group when asked", () => {
    renderMenu("/admin/mcp");
    fireEvent.click(screen.getByRole("button", { name: "Security pages" }));
    fireEvent.click(screen.getByRole("button", { name: "Communications pages" }));
    expect(groups()).toMatchObject({ Security: true, Communications: false });
    expect(JSON.parse(localStorage.getItem(ADMIN_MENU_GROUPS_KEY)!)).toEqual({
      "admin-security": true,
      "admin-connections": false,
    });
  });

  it("show the current page in its label alone: one current row, semibold, and no fill on any row", () => {
    renderMenu("/admin/accounts");
    const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.textContent?.trim())).toEqual(["Accounts & Pools"]);
    expect(current[0]).toHaveClass("font-semibold", "text-sidebar-foreground");
    expect(screen.getByRole("link", { name: "Routing & Models" })).toHaveClass("text-[color:hsl(var(--admin-row-foreground))]");
    for (const row of document.querySelectorAll("[data-sidebar-navigation-row]")) {
      expect(row.className, row.textContent ?? "").not.toMatch(/(^|\s)(hover:)?bg-/);
      expect(row.className, row.textContent ?? "").not.toMatch(/shadow/);
    }
  });
});

describe("the Admin menu's section headings", () => {
  it("link to each section's hub page, beside the chevron that opens or closes the group", () => {
    renderMenu("/admin/accounts");
    for (const [name, href] of [
      ["Installation", "/admin/installation"],
      ["AI Providers", "/admin/ai-providers"],
      ["Communications", "/admin/communications"],
      ["Security", "/admin/security"],
      ["Memory", "/admin/memory"],
    ]) {
      expect(screen.getByRole("link", { name })).toHaveAttribute("href", href);
      expect(screen.getByRole("button", { name: `${name} pages` })).toHaveAttribute("aria-expanded");
    }
  });

  it("mark the section's heading as the current page on its hub page, and open its group", () => {
    renderMenu("/admin/security");
    const current = screen.getAllByRole("link").filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.textContent?.trim())).toEqual(["Security"]);
    expect(current[0]).toHaveClass("font-semibold", "text-sidebar-foreground");
    expect(groups()).toMatchObject({ Security: true });
    expect(screen.getByRole("link", { name: "Vault" })).toBeInTheDocument();
  });

  it("go to the hub when pressed, and leave the group as it was", () => {
    renderMenu("/admin/accounts");
    fireEvent.click(screen.getByRole("link", { name: "Communications" }));
    expect(screen.getByRole("link", { name: "Communications" })).toHaveAttribute("aria-current", "page");
    expect(localStorage.getItem(ADMIN_MENU_GROUPS_KEY)).toBeNull();
  });
});

describe("parseAdminGroupChoices", () => {
  it("tolerates whatever an older build or a hand left in storage", () => {
    expect(parseAdminGroupChoices(null)).toEqual({});
    expect(parseAdminGroupChoices("admin-memory")).toEqual({});
    expect(parseAdminGroupChoices("42")).toEqual({});
    expect(parseAdminGroupChoices('["admin-memory", 3]')).toEqual({ "admin-memory": false });
    expect(parseAdminGroupChoices('{"admin-memory": true, "admin-models": "yes"}')).toEqual({ "admin-memory": true });
  });
});
