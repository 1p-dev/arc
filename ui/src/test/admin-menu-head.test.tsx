/** @vitest-environment jsdom */

// Admin has no topbar: its menu runs from the top of the window, so the way
// back to the main site is the menu's head, as settings areas usually have it
// (operator, 2026-11-15: no 1p mark there): a "Return to app" row, then
// the menu's title, "Admin", which names the menu's navigation. The same head
// is the phone drawer's on /admin, and the drawer is what switches menus by
// route, so it is the harness for "on /admin, not on /chat".

import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

import AdminSidebar from "@/components/sidebar/AdminSidebar";
import PhoneMenu from "@/mobile/PhoneMenu";
import { RAIL_ROW } from "@/components/sidebar/AdminRail";

let collapsed = false;

vi.mock("@/contexts/AdminSidebarContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/contexts/AdminSidebarContext")>();
  return {
    ...actual,
    useAdminSidebar: () => ({
      width: actual.ADMIN_SIDEBAR_DEFAULT_WIDTH,
      setWidth: () => {},
      collapsed,
      setCollapsed: () => {},
    }),
  };
});

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "project-a" },
    scopeProjectId: "project-a",
    requireProjectId: () => "project-a",
    lastProjectId: "project-a",
  }),
}));

// Reads the gateway for the Observe gate; the head does not depend on it.
vi.mock("@/hooks/usePromptCaptureEnabled", () => ({
  usePromptCaptureEnabled: () => ({ enabled: false }),
}));

vi.mock("@/components/sidebar/Sidebar", () => ({
  default: () => <nav aria-label="Shared sidebar" data-testid="shared-sidebar" />,
}));

afterEach(() => {
  cleanup();
  collapsed = false;
});

function renderDrawer(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <PhoneMenu open onOpenChange={() => {}} />
    </MemoryRouter>,
  );
}

describe("Admin menu head", () => {
  it("leads with a Return to app row, then the Admin title naming the menu, with no mark", async () => {
    renderDrawer("/admin");

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    // Not the installation's name: "Back to MAI" read oddly (operator, 2026-11-15).
    const link = within(drawer).getByRole("link", { name: "Return to app" });
    expect(link).toHaveAttribute("href", "/");
    expect(link.querySelector(".lucide-arrow-left")).not.toBeNull();
    // No 1p logomark or wordmark anywhere in the head.
    expect(drawer.querySelector("img")).toBeNull();
    // The title follows the way back and names the menu's navigation.
    const nav = within(drawer).getByRole("navigation", { name: "Admin" });
    const title = within(drawer).getByText("Admin", { selector: "p" });
    expect(link.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(title.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The sheet wears the Admin menu's ground, so the safe-area strips match it.
    expect(drawer).toHaveAttribute("data-nav-variant", "admin");
    expect(screen.queryByTestId("shared-sidebar")).toBeNull();
  });

  it("shows neither the head nor the Admin ground on /chat", async () => {
    renderDrawer("/chat/main");

    const drawer = await screen.findByRole("dialog", { name: "Navigation menu" });
    expect(within(drawer).getByTestId("shared-sidebar")).toBeInTheDocument();
    expect(within(drawer).queryByRole("link", { name: "Return to app" })).toBeNull();
    expect(drawer).not.toHaveAttribute("data-nav-variant");
  });

  it("keeps the way back as the collapsed rail's first row, named, with the arrow alone", () => {
    collapsed = true;
    render(
      <MemoryRouter initialEntries={["/admin/branding"]}>
        <AdminSidebar />
      </MemoryRouter>,
    );

    const link = screen.getByRole("link", { name: "Return to app" });
    expect(link).toHaveAttribute("href", "/");
    expect(link).toHaveAttribute("title", "Return to app");
    expect(link).not.toHaveTextContent("Return to app");
    expect(link.querySelector(".lucide-arrow-left")).not.toBeNull();
    for (const cls of RAIL_ROW.split(" ")) expect(link).toHaveClass(cls);
    // No title on the rail; the navigation is still named.
    expect(screen.queryByText("Admin", { selector: "p" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Admin" })).toBeInTheDocument();
  });

  it("parts the rail's way back from the sections with a row of room and a hairline, in the quieter tone", () => {
    collapsed = true;
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/branding"]}>
        <AdminSidebar />
      </MemoryRouter>,
    );

    const back = screen.getByRole("link", { name: "Return to app" });
    const divider = container.querySelector("[data-admin-rail-divider]");
    const first = container.querySelector("[data-admin-rail-section]");
    expect(divider).not.toBeNull();
    // Between the way back and the first section, a row (h-11) tall, with a line as wide as an icon.
    expect(back.compareDocumentPosition(divider!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider!.compareDocumentPosition(first!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider).toHaveClass("h-11");
    expect(divider!.firstElementChild).toHaveClass("h-px", "w-5", "bg-muted-foreground/25");
    // The way back is quieter than a section's icon.
    expect(back).toHaveClass("text-muted-foreground");
    expect(first).not.toHaveClass("text-muted-foreground");
  });

  it("gives the wide menu's head the same hairline and the same quieter way back", () => {
    collapsed = false;
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/branding"]}>
        <AdminSidebar />
      </MemoryRouter>,
    );

    expect(container.querySelector("[data-admin-menu-divider]")).toHaveClass("h-px", "bg-muted-foreground/25");
    expect(screen.getByRole("link", { name: "Return to app" })).toHaveClass("text-muted-foreground");
  });
});
