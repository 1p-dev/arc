/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  value: {
    enabled: true,
    projects: [],
    ready: false,
    allProjects: false,
    lastProjectId: "project-1",
    selectedProject: null,
    selectedProjectId: "project-1",
    setSelectedProjectId: vi.fn(),
    setAllProjects: vi.fn(),
    pinnedProjectIds: new Set<string>(),
    canPinProjects: true,
    setProjectPinned: vi.fn(),
    loading: true,
  } as Record<string, unknown>,
}));

vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => state.value }));
/** A phone: the row is in the drawer there (Layout mounts the column nowhere else). */
const viewport = vi.hoisted(() => ({ phone: false }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => viewport.phone }));

import { accessibleText } from "./accessible-name";
import { readSidebarProjectScope, writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import { ProjectSelector } from "@/components/ProjectSelector";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: null,
  avatar: { kind: "default" as const },
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-11T00:00:00.000Z",
  counts: {
    agent: 0,
    workspace: 0,
    memory: 0,
    job: 0,
    flow: 0,
    scheduled_task: 0,
    contact_list: 0,
  },
};

beforeEach(() => {
  localStorage.clear();
  writeSidebarProjectScope("project");
  viewport.phone = false;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  state.value = {
    enabled: true,
    projects: [project],
    ready: true,
    allProjects: false,
    lastProjectId: project.id,
    selectedProject: project,
    selectedProjectId: project.id,
    setSelectedProjectId: vi.fn(),
    setAllProjects: vi.fn(),
    pinnedProjectIds: new Set<string>(),
    canPinProjects: true,
    setProjectPinned: vi.fn(async (projectId: string, pinned: boolean) => {
      const next = new Set(state.value.pinnedProjectIds as Set<string>);
      if (pinned) next.add(projectId);
      else next.delete(projectId);
      state.value = { ...state.value, pinnedProjectIds: next };
    }),
    loading: false,
  };
});

function LocationProbe() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

/**
 * The sidebar's project row (private-repo/1p/plans/ui-shell/ ruling 12, the mock's `.proj`),
 * the one form left now that the top bar is gone (B1 as overturned): the
 * desktop column and the phone drawer render it alike (B13).
 */
function renderSelector(
  includeLocation = false,
  initialEntry = "/",
) {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <ProjectSelector />
      <div data-testid="outside" />
      {includeLocation ? <LocationProbe /> : null}
    </MemoryRouter>,
  );
}

// Asked for by label, not by role and name. `getByRole("button", { name })` recomputes
// the accessible name of every button in the document on each call, and the long-list
// tests here render 45 project rows with two buttons apiece -- measured at 1.3-2.2 s a
// call. Each of these three controls carries the string below as its own `aria-label`,
// so `getByLabelText` finds the same element for a DOM attribute lookup. The tests that
// render one or two projects still ask by role and name (Client Launch, Second Project,
// All projects), which is where the two ways of finding a control stay pinned together.
function getPickerTrigger(projectName: string) {
  return screen.getByLabelText(`Choose project. Current project: ${projectName}`);
}

function getAllProjectsTrigger() {
  return screen.getByLabelText("Choose project. Current scope: All projects");
}

function getDashboardButton(projectName: string) {
  return screen.getByLabelText(`Open ${projectName} dashboard`);
}

/** The row inside the phone drawer's primitive: a modal Radix Sheet. */
function renderInDrawer() {
  return render(
    <MemoryRouter>
      <Sheet open>
        <SheetContent side="left">
          <SheetTitle>Navigation menu</SheetTitle>
          <ProjectSelector />
        </SheetContent>
      </Sheet>
    </MemoryRouter>,
  );
}

/**
 * Gives the picker's list the overflow and the size of a list taller than its
 * box (jsdom applies no classes and lays nothing out), then turns the wheel
 * over it and says whether a scroll lock cancelled the scroll.
 */
function wheelCancelled(list: HTMLElement): boolean {
  list.style.overflowX = "hidden";
  list.style.overflowY = "auto";
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 2000 });
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 400 });
  const event = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
  list.dispatchEvent(event);
  return event.defaultPrevented;
}

describe("ProjectSelector", () => {
  it("is absent when the runtime has no project capability", () => {
    state.value = { ...state.value, enabled: false };
    renderSelector();
    expect(screen.queryByTestId("project-selector-shell")).not.toBeInTheDocument();
  });

  it("stays hidden until the persisted project selection is resolved", () => {
    state.value = {
      ...state.value,
      projects: [],
      selectedProject: null,
      loading: true,
    };

    renderSelector();

    expect(screen.queryByTestId("project-selector-shell")).not.toBeInTheDocument();
  });

  it("offers All projects as a named option without changing the current route", async () => {
    state.value = {
      ...state.value,
      projects: [project, { ...project, id: "project-2", name: "Operations" }],
    };
    renderSelector(true, "/chat/agent/main/session-1");

    fireEvent.click(getPickerTrigger("Client Launch"));
    const allProjectsOption = await screen.findByRole("option", {
      name: "All projects",
    });
    expect(screen.getAllByRole("option")[0]).toBe(allProjectsOption);
    const icon = allProjectsOption.querySelector("svg");
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(icon).toHaveClass("text-muted-foreground");
    expect(icon).not.toHaveClass("text-destructive");
    expect(icon).not.toHaveClass("text-brand-icon");
    writeSidebarProjectScope("project");
    fireEvent.click(allProjectsOption);

    expect(state.value.setAllProjects).toHaveBeenCalledWith(true);
    expect(readSidebarProjectScope()).toBe("all");
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/chat/agent/main/session-1",
    );
  });

  it("sends a non-chat entity detail to Dashboard when selecting All projects", async () => {
    renderSelector(true, "/agents/researcher");

    fireEvent.click(getPickerTrigger("Client Launch"));
    fireEvent.click(await screen.findByRole("option", { name: "All projects" }));

    expect(state.value.setAllProjects).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("location")).toHaveTextContent("/dashboard");
  });

  it("selects All projects from the keyboard", async () => {
    renderSelector();

    fireEvent.click(getPickerTrigger("Client Launch"));
    const allProjectsOption = await screen.findByRole("option", {
      name: "All projects",
    });
    const command = allProjectsOption.closest("[cmdk-root]");
    expect(command).not.toBeNull();

    fireEvent.keyDown(command!, { key: "ArrowDown" });
    expect(allProjectsOption).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(command!, { key: "Enter" });

    expect(state.value.setAllProjects).toHaveBeenCalledWith(true);
  });

  it("keeps the selector visible in all-projects mode and restores a concrete project", async () => {
    state.value = {
      ...state.value,
      ready: true,
      allProjects: true,
      selectedProject: null,
      lastProjectId: project.id,
    };
    renderSelector();

    const trigger = getAllProjectsTrigger();
    expect(trigger).toHaveTextContent("All projects");
    // The row's name reads red and its avatar is the red Globe box; the row
    // itself is never a filled red pill.
    expect(screen.getByText("All projects")).toHaveClass("text-destructive");
    expect(trigger).not.toHaveClass("bg-red-700");
    expect(trigger).not.toHaveClass("bg-primary");
    expect(trigger).toHaveClass("focus-visible:ring-ring");
    const dashboardButton = getDashboardButton("All projects");
    const avatar = dashboardButton.querySelector("[data-project-panel-avatar]");
    expect(avatar).toHaveClass(
      "bg-red-700",
      "text-white",
      "hover:bg-red-800",
      "hover:opacity-100",
      "rounded-full",
    );
    expect(dashboardButton.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(trigger.querySelector(".lucide-chevron-down")).toHaveAttribute(
      "stroke",
      "currentColor",
    );

    fireEvent.click(trigger);
    expect(
      await screen.findByRole("option", { name: "All projects" }),
    ).toBeInTheDocument();
    writeSidebarProjectScope("all");
    fireEvent.click(screen.getByRole("option", { name: "Client Launch" }));

    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(project.id);
    expect(readSidebarProjectScope()).toBe("project");
  });

  it("on a phone, dismisses the picker as an outside press, with no scrim (private-repo/1p/plans/ui-shell/, B20)", async () => {
    viewport.phone = true;
    renderSelector();

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    await screen.findByText("New project");

    expect(screen.queryByTestId("header-menu-scrim")).not.toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId("outside"));
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  });

  it("fills the sidebar's title row: the avatar 4px inside its hover shape, the name 7px after it (B75)", () => {
    renderSelector();

    // The title row (the sidebar's frame) places it after the sidebar icon;
    // the row itself carries no gutter of its own any more.
    const shell = screen.getByTestId("project-selector-shell");
    expect(shell).toHaveClass(
      "flex-1",
      "gap-[7px]",
      "rounded-[9px]",
      "pl-1",
      "pr-2",
      "py-1",
      "hover:bg-sidebar-accent",
    );
    expect(shell).not.toHaveClass("mx-2", "mt-0.5", "mb-px", "mb-1.5");
  });

  it("draws its row inside the frame it is given, and opens the picker below that frame", async () => {
    render(
      <MemoryRouter>
        <ProjectSelector wrapRow={(row) => <div data-testid="frame">{row}</div>} />
      </MemoryRouter>,
    );
    const frame = screen.getByTestId("frame");
    expect(frame).toContainElement(screen.getByTestId("project-selector-shell"));
    fireEvent.click(getPickerTrigger("Client Launch"));
    const panel = await screen.findByTestId("project-picker-inline");
    expect(frame.contains(panel)).toBe(false);
    expect(frame.nextElementSibling).toBe(panel);
  });

  it("is the mock's project row: 26px round avatar, clipped name and a muted chevron", () => {
    viewport.phone = true;
    renderSelector();

    const trigger = getPickerTrigger("Client Launch");
    const dashboardButton = getDashboardButton("Client Launch");
    // The drawer's title row holds the same row as the desktop's (B13, B75).
    const shell = screen.getByTestId("project-selector-shell");
    expect(shell).toHaveAttribute("data-project-selector-variant", "panel");
    expect(shell).toHaveClass("gap-[7px]", "rounded-[9px]", "pl-1", "py-1", "hover:bg-sidebar-accent");
    expect(trigger).not.toHaveAttribute("title");
    expect(trigger).toHaveClass("min-w-0", "flex-1", "rounded-[8px]", "text-left");
    expect(trigger).not.toHaveClass("bg-primary");
    // The avatar is the Dashboard button: the default project's glyph in the
    // primary box, a 26px circle.
    expect(dashboardButton).toHaveClass("h-[26px]", "w-[26px]");
    const avatar = dashboardButton.querySelector("[data-project-panel-avatar]");
    expect(avatar).toHaveClass(
      "h-[26px]",
      "w-[26px]",
      "rounded-full",
      "[corner-shape:round]",
      "bg-primary",
      "text-primary-foreground",
    );
    expect(avatar).toHaveAttribute("aria-hidden", "true");
    expect(dashboardButton.querySelector(".lucide-folder-kanban")).toHaveClass(
      "h-3.5",
      "w-3.5",
    );
    const chevron = trigger.querySelector(".lucide-chevron-down");
    expect(chevron).toHaveClass("shrink-0", "text-muted-foreground");
    expect(trigger).toHaveTextContent("Client Launch");
    const projectName = screen.getByText("Client Launch");
    expect(projectName).toHaveClass("truncate", "text-sm", "font-medium");
    const anchor = screen.getByTestId("project-selector-anchor");
    expect(anchor).toContainElement(trigger);
    expect(anchor).not.toContainElement(dashboardButton);
    expect(anchor.previousElementSibling).toBe(dashboardButton);
    // The drawer raises both to a finger's 44px (Sidebar's drawer aside).
    expect(dashboardButton).toHaveAttribute("data-sidebar-touch-target");
    expect(trigger).toHaveAttribute("data-sidebar-touch-target");
  });

  it("shows the project's description as the row's muted line, and none when it has none", () => {
    const described = { ...project, description: "Launch plan for the client" };
    state.value = {
      ...state.value,
      projects: [described],
      selectedProject: described,
    };
    const { unmount } = renderSelector();
    const line = screen.getByText("Launch plan for the client");
    expect(line).toHaveClass("truncate", "text-[11px]", "text-muted-foreground");
    expect(getPickerTrigger("Client Launch")).toContainElement(line);
    unmount();

    state.value = { ...state.value, projects: [project], selectedProject: project };
    renderSelector();
    expect(getPickerTrigger("Client Launch").querySelector(".text-\\[11px\\]")).toBeNull();
  });

  it("opens the dashboard from the avatar without opening the project picker", () => {
    renderSelector(true);

    const trigger = getPickerTrigger("Client Launch");
    const dashboardButton = getDashboardButton("Client Launch");
    fireEvent.click(dashboardButton);

    expect(screen.getByTestId("location")).toHaveTextContent("/dashboard");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(dashboardButton).not.toHaveAttribute("aria-expanded");
    expect(dashboardButton).not.toHaveAttribute("aria-haspopup");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("falls back safely when a pre-avatar runtime payload is rendered", () => {
    const legacyProject = { ...project } as Record<string, unknown>;
    delete legacyProject.avatar;
    state.value = {
      ...state.value,
      projects: [legacyProject],
      selectedProject: legacyProject,
    };

    renderSelector();

    const dashboardButton = getDashboardButton("Client Launch");
    expect(
      dashboardButton.querySelector(".lucide-folder-kanban"),
    ).not.toBeNull();
  });

  it("keeps uploaded project avatars full-size in the row's circle", () => {
    const imageProject = {
      ...project,
      avatar: { kind: "image" as const, value: "revision-1" },
    };
    state.value = {
      ...state.value,
      projects: [imageProject],
      selectedProject: imageProject,
    };

    renderSelector();

    const dashboardButton = getDashboardButton("Client Launch");
    expect(dashboardButton.querySelector("[data-project-panel-avatar]")).not.toHaveClass("bg-primary");
    expect(dashboardButton.querySelector("img")).toHaveClass(
      "h-[26px]",
      "w-[26px]",
      "rounded-full",
    );
  });

  it("renders custom project icons in the trigger and project rows", async () => {
    const selectedProject = {
      ...project,
      avatar: { kind: "icon" as const, value: "lucide:brain" },
    };
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Operations",
      avatar: { kind: "icon" as const, value: "lucide:briefcase" },
    };
    state.value = {
      ...state.value,
      projects: [selectedProject, secondProject],
      selectedProject,
    };
    renderSelector();

    expect(
      getDashboardButton("Client Launch").querySelector(".lucide-brain"),
    ).not.toBeNull();
    fireEvent.click(getPickerTrigger("Client Launch"));
    expect(
      (await screen.findByRole("option", { name: "Operations" })).querySelector(
        ".lucide-briefcase",
      ),
    ).not.toBeNull();
  });

  it("in the desktop column, opens in place under the row like the agent list, and the chevron turns up", async () => {
    const secondProject = { ...project, id: "project-2", name: "Second Project" };
    state.value = { ...state.value, projects: [project, secondProject] };
    renderSelector();

    const trigger = getPickerTrigger("Client Launch");
    const chevron = trigger.querySelector(".lucide-chevron-down")!;
    expect(chevron).not.toHaveClass("rotate-180");
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(chevron).toHaveClass("rotate-180");
    const panel = screen.getByTestId("project-picker-inline");
    expect(trigger).toHaveAttribute("aria-controls", panel.id);
    // In the column's flow, straight after the row: no popover, no dialog.
    expect(screen.getByTestId("project-selector-shell").nextElementSibling).toBe(panel);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // The panel carries the recessed tone; the list inside it is see-through.
    expect(panel.querySelector("[cmdk-root]")).toHaveClass("bg-transparent");
    // Its dividers stand 8px clear of the rows, a tone darker on the panel (2026-10-27).
    const separator = screen.getByTestId("all-projects-separator");
    expect(separator).toHaveClass("my-2", "h-px");
    expect(separator.className).toContain("_86%,hsl(var(--sidebar-foreground)))]");
    // The rows start on the agent list's 9px inset, so their avatars line up
    // with the nav's icons.
    expect(screen.getByRole("option", { name: "All projects" })).toHaveClass("px-[9px]");
    expect(screen.getByRole("option", { name: "Second Project" })).toHaveClass("pl-[9px]");
    // The arrows work at once: the list's root took the focus.
    expect(document.activeElement).toBe(panel.querySelector("[cmdk-root]"));

    // It fills the column: the panel grows, the list has no cap of its own.
    // With the person's card hidden it is the column's last child, 8px off
    // the foot as off either side (operator, 2026-11-15).
    expect(panel).toHaveClass("flex-1", "min-h-0", "mx-2", "mb-2");
    expect(screen.getByRole("listbox")).toHaveClass("max-h-none");

    // A second press closes it and turns the chevron back.
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(chevron).not.toHaveClass("rotate-180");
    expect(screen.queryByTestId("project-picker-inline")).not.toBeInTheDocument();

    // Escape closes it and hands the focus back to the row.
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("option", { name: "All projects" }), { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(document.activeElement).toBe(trigger);
  });

  it("in the desktop column, closes on a press outside the picker and its row, and on none inside them (operator, 2026-11-15)", () => {
    const many = Array.from({ length: 21 }, (_, index) => ({
      ...project,
      id: `project-${index + 1}`,
      name: index === 0 ? project.name : `Project ${index + 1}`,
    }));
    state.value = { ...state.value, projects: many };
    renderSelector();

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    const panel = screen.getByTestId("project-picker-inline");

    // Inside: the search, a row, the list and the footer keep it open. (Found
    // by attribute and text: a role query over 21 rows is slow, as above.)
    fireEvent.pointerDown(screen.getByPlaceholderText("Search projects..."));
    fireEvent.pointerDown(panel.querySelector("[cmdk-item][data-value='project-2']")!);
    fireEvent.pointerDown(panel.querySelector("[cmdk-list]")!);
    fireEvent.pointerDown(screen.getByText("New project"));
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    // The row's press is its own: the trigger's pointerdown leaves it open,
    // so its click toggles it shut rather than closing and reopening it.
    fireEvent.pointerDown(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    // Anywhere else closes it, and its search starts empty next time.
    fireEvent.click(trigger);
    fireEvent.change(screen.getByPlaceholderText("Search projects..."), { target: { value: "Project 2" } });
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(panel).not.toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.getByPlaceholderText("Search projects...")).toHaveValue("");
  });

  it("in the desktop column, a touch outside closes the picker on its click, so a scroll that starts there leaves it open", () => {
    /** jsdom has no PointerEvent: a pointerdown that says it is a finger. */
    const touchDown = (target: Element) => {
      const event = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "pointerType", { value: "touch" });
      target.dispatchEvent(event);
    };
    renderSelector();
    const trigger = getPickerTrigger("Client Launch");
    const outside = screen.getByTestId("outside");
    fireEvent.click(trigger);

    // A finger down outside that turns into a scroll brings no click.
    touchDown(outside);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    // The next press, inside, drops that wait: its click keeps the picker.
    const panel = screen.getByTestId("project-picker-inline");
    touchDown(panel);
    fireEvent.click(panel);
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    // A tap outside closes it on its click.
    touchDown(outside);
    fireEvent.click(outside);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("in the desktop column, closes the inline picker on a route change", async () => {
    function GoElsewhere() {
      const navigate = useNavigate();
      return <button type="button" onClick={() => navigate("/manage/memories")}>Go elsewhere</button>;
    }
    render(
      <MemoryRouter initialEntries={["/"]}>
        <ProjectSelector />
        <GoElsewhere />
      </MemoryRouter>,
    );

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    expect(screen.getByTestId("project-picker-inline")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Go elsewhere"));
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
    expect(screen.queryByTestId("project-picker-inline")).not.toBeInTheDocument();
  });

  it("on a phone, opens the one sheet and selects another project", async () => {
    viewport.phone = true;
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
      selectedProject: project,
      selectedProjectId: project.id,
    };
    renderSelector();

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("data-state", "open");
    const panel = (await screen.findByText("New project")).closest(
      '[role="dialog"]',
    );
    // The one sheet from the bottom (mobile shell, section 04), as tall as the list up to 85% of the frame, on the
    // popover's tone; nothing but a sheet opens over a page at phone width.
    expect(panel).toHaveAttribute("data-project-picker-sheet");
    expect(panel).toHaveAttribute("data-sheet-height", "content");
    expect(panel).toHaveClass("max-h-[85%]", "bg-popover");
    // A clip at its round corners would take ClearType from its text on Windows (measured 2026-12-24).
    expect(panel).not.toHaveClass("overflow-hidden");
    expect(panel?.querySelector("[data-sheet-foot]")).not.toBeNull();
    const secondProjectOption = screen.getByRole("option", {
      name: "Second Project",
    });
    expect(secondProjectOption).toHaveAttribute("data-selected", "false");
    fireEvent.pointerMove(secondProjectOption);
    expect(secondProjectOption).toHaveAttribute("data-selected", "true");
    fireEvent.pointerLeave(secondProjectOption);
    expect(secondProjectOption).toHaveAttribute("data-selected", "false");
    const responsiveControls = screen
      .getByRole("button", { name: "Edit Second Project" })
      .closest("[data-project-row-controls]");
    expect(responsiveControls).toHaveClass(
      "opacity-100",
      "md:opacity-0",
      "md:group-hover:opacity-100",
    );
    expect(
      screen.getByRole("button", { name: "Edit Second Project" }),
    ).toHaveClass("h-11", "w-11", "md:h-8", "md:w-8");

    fireEvent.click(screen.getByRole("option", { name: "Second Project" }));
    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(
      secondProject.id,
    );
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("option", { name: "Second Project" })).not.toBeInTheDocument();
  });

  it("on a phone, keeps the project list rendered inside the sheet while it slides closed", async () => {
    viewport.phone = true;
    const secondProject = { ...project, id: "project-2", name: "Second Project" };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
      selectedProject: project,
      selectedProjectId: project.id,
    };
    const realStyle = window.getComputedStyle.bind(window);
    const closed = (element: Element) =>
      (element.matches("[data-player-one-modal-layer]") ? element.querySelector('[role="dialog"]') : element)
        ?.getAttribute("data-state") === "closed";
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((element: Element, pseudo?: string | null) => {
      const style = realStyle(element, pseudo);
      if (!element.matches('[role="dialog"], [data-player-one-modal-layer]')) return style;
      return new Proxy(style, {
        get: (target, prop) => {
          if (prop === "animationName") return closed(element) ? "sheet-out" : "none";
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
    try {
      renderSelector();
      fireEvent.click(getPickerTrigger("Client Launch"));
      const sheet = (await screen.findByText("New project")).closest<HTMLElement>("[data-project-picker-sheet]")!;
      fireEvent.click(within(sheet).getByRole("option", { name: "Second Project" }));
      // While the sheet is still sliding closed, its content stays drawn rather than emptying.
      expect(sheet).toHaveAttribute("data-state", "closed");
      expect(within(sheet).getByRole("option", { name: "Second Project" })).toBeInTheDocument();
    } finally {
      styleSpy.mockRestore();
    }
  });

  it("opens the destination project dashboard when switching from an existing chat", async () => {
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
      selectedProject: project,
      selectedProjectId: project.id,
    };
    renderSelector(true, "/chat/agent/main/aa/session-1");

    fireEvent.click(getPickerTrigger("Client Launch"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Second Project" }),
    );

    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(
      secondProject.id,
    );
    expect(screen.getByTestId("location")).toHaveTextContent("/dashboard");
  });

  it.each(["/", "/chat", "/chat/helper-agent"])(
    "on the new-chat page (%s), picking a project in the desktop menu returns focus to the message box",
    async (newChatRoute) => {
      const secondProject = {
        ...project,
        id: "project-2",
        name: "Second Project",
      };
      state.value = {
        ...state.value,
        projects: [project, secondProject],
        selectedProject: project,
        selectedProjectId: project.id,
      };
      render(
        <MemoryRouter initialEntries={[newChatRoute]}>
          <ProjectSelector />
          <main id="main-content">
            <div className="composer-root">
              <textarea aria-label="Message" />
            </div>
          </main>
        </MemoryRouter>,
      );

      const messageBox = screen.getByLabelText("Message");
      messageBox.focus();
      expect(document.activeElement).toBe(messageBox);

      fireEvent.click(getPickerTrigger("Client Launch"));
      expect(document.activeElement).not.toBe(messageBox);

      fireEvent.click(await screen.findByRole("option", { name: "Second Project" }));

      expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(secondProject.id);
      expect(screen.queryByTestId("project-picker-inline")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(messageBox);
    },
  );

  it("outside the new-chat page or in the phone drawer, picking a project does not steal focus to a composer", async () => {
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
      selectedProject: project,
      selectedProjectId: project.id,
    };

    const nonNewChat = render(
      <MemoryRouter initialEntries={["/inbox"]}>
        <ProjectSelector />
        <main id="main-content">
          <div className="composer-root">
            <textarea aria-label="Inbox reply" />
          </div>
        </main>
      </MemoryRouter>,
    );
    fireEvent.click(getPickerTrigger("Client Launch"));
    fireEvent.click(await screen.findByRole("option", { name: "Second Project" }));
    expect(document.activeElement).not.toBe(screen.getByLabelText("Inbox reply"));
    nonNewChat.unmount();

    viewport.phone = true;
    render(
      <MemoryRouter initialEntries={["/"]}>
        <ProjectSelector />
        <main id="main-content">
          <div className="composer-root">
            <textarea aria-label="Phone message" />
          </div>
        </main>
      </MemoryRouter>,
    );
    fireEvent.click(getPickerTrigger("Client Launch"));
    fireEvent.click(await screen.findByRole("option", { name: "Second Project" }));
    expect(document.activeElement).not.toBe(screen.getByLabelText("Phone message"));
  });

  it("selects a row and closes the picker before opening its Overview", async () => {
    const secondProject = {
      ...project,
      id: "project-2",
      name: "Second Project",
    };
    state.value = {
      ...state.value,
      projects: [project, secondProject],
    };
    renderSelector(true);

    fireEvent.click(getPickerTrigger("Client Launch"));
    fireEvent.click(
      await screen.findByRole("button", { name: "Edit Second Project" }),
    );

    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith(
      secondProject.id,
    );
    expect(screen.getByTestId("location")).toHaveTextContent(/^\/project$/);
    expect(
      screen.queryByRole("button", { name: "Edit Second Project" }),
    ).not.toBeInTheDocument();
  });

  it("has no Manage Project row in its footer: the footer only makes a new project", async () => {
    renderSelector();

    fireEvent.click(getPickerTrigger("Client Launch"));
    const newProject = await screen.findByRole("button", { name: "New project" });
    expect(screen.queryByRole("button", { name: "Manage Project" })).not.toBeInTheDocument();
    // One full-width row, its icon on the rows' 9px inset.
    expect(newProject).toHaveClass("w-full", "px-[9px]");
    expect(newProject.parentElement!.querySelectorAll("button")).toHaveLength(1);
  });

  it.each([
    ["the desktop column", false, "text-sidebar-foreground"],
    ["the phone's sheet", true, "text-popover-foreground"],
  ])(
    "in %s, pins New project under the list, bold in the full text colour, with the raised shadow along its top (Frank, 2026-11-15)",
    async (_where, phone, textTone) => {
      viewport.phone = phone;
      renderSelector();

      fireEvent.click(getPickerTrigger("Client Launch"));
      const newProject = await screen.findByRole("button", { name: "New project" });
      const footer = screen.getByTestId("project-picker-footer");
      // Out of the list's scroll, so it stays in sight however far the list scrolls.
      expect(footer).toContainElement(newProject);
      expect(newProject.closest("[cmdk-list]")).toBeNull();
      // The raised tier's shadow, clipped to the footer's top edge, and a hairline there in
      // light (dark's comes with the tier).
      expect(footer).toHaveClass("shrink-0", "shadow-raised", "[clip-path:inset(-3rem_0_0_0)]", "border-t", "dark:border-t-0");
      // Bold in the full text colour, the + with it, and a thumb's 44px on a phone.
      expect(newProject).toHaveClass("font-semibold", textTone, "min-h-11");
      expect(newProject.querySelector("svg")).not.toHaveClass("text-muted-foreground");
    },
  );

  it("exposes the full selected project name through the compact trigger", () => {
    const longName = "Project with a selected name longer than forty characters";
    state.value = {
      ...state.value,
      selectedProject: { ...project, name: longName },
    };
    renderSelector();
    expect(
      getPickerTrigger(longName),
    ).toHaveAttribute("title", longName);
    expect(screen.getByText(longName)).toHaveClass("truncate");
  });

  it("searches and incrementally reveals projects as the list is scrolled", async () => {
    const longProjectName =
      "Project with a deliberately long name for tooltip coverage";
    const projects = Array.from({ length: 85 }, (_, index) => ({
      ...project,
      id: `project-${index + 1}`,
      name:
        index === 29
          ? longProjectName
          : `Project ${String(index + 1).padStart(2, "0")}`,
    }));
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[0],
      selectedProjectId: projects[0].id,
    };
    renderSelector();

    // One role sweep per DOM state, then rows are picked out of it. Six
    // `getByRole("option" | "button", { name })` calls against this 45-project list cost
    // 1.3-2.2 s EACH on an idle box and were the whole of the test's 7.2 s; a loaded
    // four-vCPU runner then walked it past even the 30 s ceiling this test used to
    // carry. `getAllByRole("option")` is 129 ms and is paid three times, once per state
    // the list is in. See src/test/accessible-name.ts.
    let options = new Map<string, HTMLElement>();
    const readOptions = () => {
      // `hidden: true` skips the a11y-tree filter, which is the whole cost of a role
      // sweep: 85 ms against 1 ms for the same twenty-one options, because the filter
      // walks getComputedStyle up every ancestor. The filter is paid ONCE below, on the
      // first state, which is what keeps these cheap reads honest.
      options = new Map(
        screen
          .getAllByRole("option", { hidden: true })
          .map((el) => [accessibleText(el), el as HTMLElement]),
      );
    };
    const option = (name: string) => {
      const el = options.get(name);
      expect(el, `option named "${name}"`).toBeTruthy();
      return el!;
    };
    const buttonNames = () =>
      screen
        .getAllByRole("button", { hidden: true })
        .map((el) => el.getAttribute("aria-label") ?? accessibleText(el));

    fireEvent.click(getPickerTrigger("Project 01"));
    expect(
      await screen.findByPlaceholderText("Search projects..."),
    ).toBeInTheDocument();
    readOptions();
    // The one paid sweep: every option the cheap reads see is also exposed to the
    // accessibility tree, so nothing below is asserting against a row a screen reader
    // could not reach.
    expect(screen.getAllByRole("option")).toHaveLength(options.size);
    // It opens with sixty rows, more than the tallest column shows with the
    // sentinel's margin, so opening never chains reveals (2026-10-27: it blinked).
    // The current project is one of them: it stays in its place in the tree.
    expect(screen.getByText("Project 60")).toBeInTheDocument();
    expect(screen.queryByText("Project 61")).not.toBeInTheDocument();
    // The filter menu's row (private-repo/1p/plans/ui-shell/ B51): 32px at 13px with 9px
    // corners, 44px on a phone, and no divider under each row.
    expect(option("Project 02")).toHaveClass(
      "cursor-pointer",
      "rounded-[9px]",
      "w-full",
      "min-h-11",
      "md:min-h-8",
      "text-sm",
    );
    expect(option("Project 02").parentElement).toHaveClass("w-full");
    expect(option("Project 02").parentElement?.className).not.toMatch(/border-dashed/);
    expect(option("Project 02")).not.toHaveAttribute("title");
    expect(screen.getByLabelText("Pin Project 02")).toHaveClass("cursor-pointer");
    const desktopControls = screen
      .getByLabelText("Edit Project 02")
      .closest("[data-project-row-controls]");
    expect(desktopControls).toHaveClass(
      "opacity-100",
      "md:opacity-0",
      "md:group-hover:opacity-100",
      "md:group-focus-within:opacity-100",
    );
    expect(option("Project 02").querySelector(".lucide-check")).toBeNull();
    // On desktop the hidden controls take no room: they float at the row's
    // right edge and the name runs to the row's inset, stopping short of
    // them (two 32px buttons) only while the row is hovered or focused.
    expect(desktopControls).toHaveClass("md:absolute", "md:inset-y-0", "md:right-0");
    expect(option("Project 02").querySelector("[data-project-row-name]")).toHaveClass(
      "flex-1",
      "truncate",
      "md:pr-[9px]",
      "md:group-hover:pr-16",
      "md:group-focus-within:pr-16",
    );

    const list = screen.getByRole("listbox");
    // Inline, the list takes all the height the column gives it.
    expect(list).toHaveClass("max-h-none");
    expect(list).toHaveClass("scrollbar-none");
    Object.defineProperties(list, {
      scrollHeight: { configurable: true, value: 1_000 },
      clientHeight: { configurable: true, value: 500 },
      scrollTop: { configurable: true, value: 450 },
    });
    fireEvent.scroll(list);
    expect(
      list.parentElement?.querySelector("[data-overlay-scrollbar]"),
    ).toHaveClass("opacity-100");
    await waitFor(() =>
      expect(screen.getByText("Project 80")).toBeInTheDocument(),
    );
    readOptions();
    expect(option(longProjectName)).toHaveAttribute("title", longProjectName);
    expect(screen.queryByText("Project 81")).not.toBeInTheDocument();
    // The list reveals more rows as it is scrolled; it never paginates. Asked as "no
    // control offers a page", because the previous form named one exact string,
    // "Next project page", that no component in this repository has ever rendered --
    // so it returned null whatever the picker did, and cost 205 ms to do it.
    expect(buttonNames().filter((name) => /page|next|load more/i.test(name))).toEqual([]);

    fireEvent.change(screen.getByPlaceholderText("Search projects..."), {
      target: { value: "Project 85" },
    });
    await waitFor(() =>
      expect(screen.getByText("Project 85")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Project 21")).not.toBeInTheDocument();

    const searchInput = screen.getByPlaceholderText("Search projects...");
    const clearButton = screen.getByLabelText("Clear project search");
    expect(clearButton).toHaveClass("cursor-pointer");
    expect(clearButton.firstElementChild).toHaveClass(
      "rounded-full",
      "bg-muted",
    );
    fireEvent.click(clearButton);
    expect(searchInput).toHaveValue("");
    expect(searchInput).toHaveFocus();
    readOptions();
    expect(option("Project 02")).toBeInTheDocument();
    expect(screen.queryByLabelText("Clear project search")).not.toBeInTheDocument();
  });

  it("does not add search chrome to a short project list", async () => {
    renderSelector();
    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    const createButton = await screen.findByText("New project");
    const panel = screen.getByTestId("project-picker-inline");
    expect(panel).toContainElement(createButton);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveClass("rounded-[8px]");
    expect(trigger).not.toHaveClass("bg-primary");
    expect(trigger.querySelector(".lucide-chevron-down")).not.toBeNull();
    expect(panel?.querySelector("[cmdk-root]")).toHaveClass("rounded-none");
    // A recessed panel, a step darker than the sidebar, so it reads as a different layout (2026-10-27).
    expect(panel).toHaveClass("rounded-[12px]", "py-1", "pl-1");
    // Its right edge is the scrollbar's: no padding there, the list keeps the rows' inset (2026-10-27).
    expect(panel).not.toHaveClass("p-1", "pr-1");
    expect(screen.getByRole("listbox")).toHaveClass("pr-1");
    // The list (and the scrollbar beside it) sits straight in the panel, so its right edge is the panel's.
    expect(screen.getByRole("listbox").closest("[cmdk-root]")!.parentElement).toBe(panel);
    expect(panel.className).toContain("bg-[color-mix(in_srgb,hsl(var(--sidebar-background))_96%,hsl(var(--sidebar-foreground)))]");
    expect(panel?.querySelector("[cmdk-root]")).toHaveClass("bg-transparent");
    expect(createButton).toHaveClass("cursor-pointer");
    expect(
      screen.getByRole("option", { name: "Client Launch" }),
    ).toHaveAttribute("aria-current", "true");
    expect(
      screen.getByRole("option", { name: "All projects" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("listbox")).toHaveClass("w-full");
    expect(screen.queryByText("No projects found.")).not.toBeInTheDocument();
    fireEvent.mouseEnter(createButton.parentElement!);
    expect(
      screen.queryByPlaceholderText("Search projects..."),
    ).not.toBeInTheDocument();
  });

  it("persists pinned projects through the server context and keeps them first", async () => {
    const projects = Array.from({ length: 25 }, (_, index) => ({
      ...project,
      id: `project-${index + 1}`,
      name: `Project ${String(index + 1).padStart(2, "0")}`,
    }));
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[0],
      selectedProjectId: projects[0].id,
    };
    const firstRender = renderSelector();

    fireEvent.click(getPickerTrigger("Project 01"));
    expect((await screen.findAllByRole("option"))[1]).toHaveTextContent(
      "Project 01",
    );
    // By label: both controls carry these strings as their own aria-label, and asking
    // by role and name recomputes the accessible name of all fifty buttons this
    // 25-project list renders. Same reason as the helpers at the top of the file.
    fireEvent.click(screen.getByLabelText("Pin Project 20"));

    await waitFor(() =>
      expect(screen.getAllByRole("option")[1]).toHaveTextContent("Project 20"),
    );
    const unpinButton = screen.getByLabelText("Unpin Project 20");
    expect(unpinButton).toHaveClass("text-primary");
    expect(unpinButton).toHaveClass("w-11", "md:w-8");
    expect(unpinButton.closest('[role="option"]')).toHaveClass("pr-0");
    expect(unpinButton.querySelector("svg")).toHaveClass("fill-current");
    expect(screen.getAllByTestId("pinned-projects-separator")).toHaveLength(1);
    for (const separator of screen.getAllByTestId(
      "pinned-projects-separator",
    )) {
      // The inline panel's hairline: 8px clear of the rows, a tone darker than the panel.
      expect(separator).toHaveClass("h-px", "my-2");
      expect(separator.className).toContain("_86%,hsl(var(--sidebar-foreground)))]");
    }
    expect(state.value.setSelectedProjectId).not.toHaveBeenCalled();
    expect(state.value.setProjectPinned).toHaveBeenCalledWith("project-20", true);
    expect(localStorage.getItem("aa:pinnedProjectIds")).toBeNull();

    firstRender.unmount();
    renderSelector();
    fireEvent.click(getPickerTrigger("Project 01"));
    expect((await screen.findAllByRole("option"))[1]).toHaveTextContent(
      "Project 20",
    );
  });

  it("orders pinned and unpinned projects by recent use, the current one among them", async () => {
    const projects = [
      { ...project, id: "project-alpha", name: "Alpha" },
      { ...project, id: "project-beta", name: "Beta" },
      { ...project, id: "project-gamma", name: "Gamma" },
      { ...project, id: "project-unused", name: "Unused" },
    ];
    localStorage.setItem("aa:pinnedProjectIds", '["project-alpha"]');
    localStorage.setItem(
      "aa:recentProjectUsage",
      JSON.stringify({
        "project-alpha": 100,
        "project-beta": 200,
        "project-gamma": 300,
      }),
    );
    state.value = {
      ...state.value,
      projects,
      selectedProject: projects[2],
      selectedProjectId: projects[2].id,
      lastProjectId: projects[2].id,
      pinnedProjectIds: new Set(["project-beta"]),
    };
    renderSelector();

    fireEvent.click(getPickerTrigger("Gamma"));
    expect(
      (await screen.findAllByRole("option")).map((option) => option.textContent),
    ).toEqual(["All projects", "Beta", "Gamma", "Alpha", "Unused"]);
    expect(localStorage.getItem("aa:pinnedProjectIds")).toBe('["project-alpha"]');
  });

  it("hides pin actions when the connected runtime lacks server pinning", async () => {
    state.value = {
      ...state.value,
      projects: [project, { ...project, id: "project-2", name: "Second" }],
      canPinProjects: false,
    };

    renderSelector();
    fireEvent.click(getPickerTrigger("Client Launch"));

    await screen.findByRole("option", { name: "Second" });
    expect(screen.queryByRole("button", { name: "Pin Second" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit Second" })).toBeInTheDocument();
  });
});

describe("ProjectSelector in the phone drawer", () => {
  // The drawer is a modal Sheet whose scroll lock cancels every wheel and touch
  // move that starts outside its content, and the picker is portalled to body.
  // Found by the shell audit: the list scrolled 0px by finger in the drawer.
  it("lets its list scroll inside the drawer, because it is modal there", async () => {
    viewport.phone = true;
    renderInDrawer();

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox");
    // The picker is outside the sheet's content, as before; its own lock is
    // what lets the list scroll.
    const sheet = screen.getByText("Navigation menu").closest("[role='dialog']")!;
    expect(sheet.contains(trigger)).toBe(true);
    expect(sheet.contains(list)).toBe(false);
    expect(wheelCancelled(list)).toBe(false);
    // The sheet's lock still holds everywhere else.
    const outside = document.createElement("div");
    document.body.appendChild(outside);
    try {
      const event = new WheelEvent("wheel", { deltaY: 120, bubbles: true, cancelable: true });
      outside.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    } finally {
      outside.remove();
    }
  });

  it("still selects a project from the drawer and closes", async () => {
    viewport.phone = true;
    state.value = {
      ...state.value,
      projects: [project, { ...project, id: "project-2", name: "Second Project" }],
    };
    renderInDrawer();

    const trigger = getPickerTrigger("Client Launch");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("option", { name: "Second Project" }));

    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith("project-2");
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
  });
});

/**
 * The project tree in the sidebar's picker (private-repo/1p/plans/projects/sections/07-project-parents.md,
 * U1; the approved mock .local/mockups/project-includes/final.html, section 1).
 */
describe("ProjectSelector's project tree", () => {
  const g1 = { ...project, id: "g1", name: "Northwind Holding", parentId: null };
  const europe = { ...project, id: "europe", name: "Europe", parentId: "g1" };
  const acme = { ...project, id: "acme", name: "Acme Ltd", description: "Customer accounts", parentId: "europe" };
  const beta = { ...project, id: "beta", name: "Beta GmbH", parentId: "g1" };
  const house = { ...project, id: "house", name: "House move", parentId: null };

  function renderTree(current = acme, pinned: string[] = []) {
    state.value = {
      ...state.value,
      projects: [house, acme, beta, europe, g1],
      selectedProject: current,
      selectedProjectId: current.id,
      lastProjectId: current.id,
      pinnedProjectIds: new Set(pinned),
    };
    return renderSelector();
  }

  it("the current project stays in the list, highlighted", async () => {
    renderTree();
    fireEvent.click(getPickerTrigger("Acme Ltd"));

    const current = await screen.findByRole("option", { name: "Acme Ltd" });
    expect(current).toHaveAttribute("aria-current", "true");
    expect(current).toHaveAttribute("data-current-project");
    expect(current).toHaveClass("!bg-primary", "!text-primary-foreground");
    expect(screen.getByRole("option", { name: "Europe" })).not.toHaveAttribute("aria-current");
  });

  it.each([
    ["desktop", false],
    ["phone", true],
  ] as const)("the current row's avatar shows on its highlight, on the %s at every depth", async (_where, phone) => {
    viewport.phone = phone;
    for (const current of [g1, europe, acme]) {
      const { unmount } = renderTree(current);
      fireEvent.click(getPickerTrigger(current.name));
      const row = await screen.findByRole("option", { name: current.name });

      // The highlight is the primary, which is the brand tone itself, so the
      // glyph takes the row's foreground there and the brand tone elsewhere.
      expect(row).toHaveClass("!bg-primary", "!text-primary-foreground");
      const glyph = row.querySelector(".lucide-folder-kanban");
      expect(glyph).toHaveClass("text-current");
      expect(glyph).not.toHaveClass("text-brand-icon");
      expect(screen.getByRole("option", { name: "House move" }).querySelector(".lucide-folder-kanban")).toHaveClass(
        "text-brand-icon",
      );
      unmount();
    }

    // An initials tile keeps its own colours there, as the mock's current row keeps its tile.
    const initials = { ...acme, avatar: { kind: "initials" as const } };
    state.value = {
      ...state.value,
      projects: [house, initials, beta, europe, g1],
      selectedProject: initials,
      selectedProjectId: initials.id,
      lastProjectId: initials.id,
    };
    renderSelector();
    fireEvent.click(getPickerTrigger("Acme Ltd"));
    const tile = (await screen.findByRole("option", { name: /Acme Ltd/ })).querySelector("span[aria-hidden='true']");
    expect(tile).toHaveTextContent("AL");
    expect(tile?.className).toMatch(/\bbg-\w+-100\b/);
  });

  it("the tree guide hides on a filled row: the current one and the one the pointer or keyboard is on", async () => {
    renderTree();
    fireEvent.click(getPickerTrigger("Acme Ltd"));
    const current = await screen.findByRole("option", { name: "Acme Ltd" });

    // The hairline under the parent's avatar ran through the dark current row
    // as a light stripe; a filled row covers it.
    expect(current).toHaveAttribute("aria-current", "true");
    expect(current).toHaveClass("before:w-px", "aria-[current=true]:before:hidden", "data-[selected=true]:before:hidden");
    // An indented row that is not filled keeps its guide until it is hovered or reached by the keyboard.
    const europeRow = screen.getByRole("option", { name: "Europe" });
    expect(europeRow).not.toHaveAttribute("aria-current");
    expect(europeRow).toHaveClass("before:w-px", "data-[selected=true]:before:hidden");
  });

  it("a screen reader hears where an indented row sits, not only its name", async () => {
    renderTree(house);
    fireEvent.click(getPickerTrigger("House move"));

    expect(await screen.findByRole("option", { name: "Acme Ltd" })).toHaveAccessibleDescription(
      "In Northwind Holding › Europe",
    );
    expect(screen.getByRole("option", { name: "Europe" })).toHaveAccessibleDescription("In Northwind Holding");
    expect(screen.getByRole("option", { name: "Northwind Holding" })).not.toHaveAttribute("aria-describedby");
  });

  it("the trigger shows the ancestor path for a project with a parent", () => {
    renderTree();

    const trigger = getPickerTrigger("Acme Ltd");
    // The path, not the description, for a project with a parent.
    expect(trigger).toHaveTextContent("Northwind Holding › Europe");
    expect(trigger).not.toHaveTextContent("Customer accounts");
  });

  it("the trigger keeps the nearest parent in sight: the far ancestors give way first", () => {
    renderTree();

    const trigger = getPickerTrigger("Acme Ltd");
    const line = trigger.querySelector("[data-project-path-line]");
    // The whole path is the line's title and the trigger's description.
    expect(line).toHaveAttribute("title", "Northwind Holding › Europe");
    expect(trigger).toHaveAccessibleDescription("In Northwind Holding › Europe");
    // The far part shrinks first, down to its ellipsis; the parent, separator
    // first, keeps its width and is cut only after that.
    const far = line?.querySelector("[data-project-path-far]");
    const parent = line?.querySelector("[data-project-path-parent]");
    expect(line).toHaveClass("flex", "min-w-0", "text-[11px]", "text-muted-foreground");
    expect(far?.textContent).toBe("Northwind Holding");
    expect(far).toHaveClass("truncate", "min-w-0");
    expect(far).not.toHaveClass("shrink-0");
    expect(far?.nextElementSibling).toBe(parent);
    expect(parent?.textContent).toBe(" › Europe");
    expect(parent).toHaveClass("shrink-0", "max-w-[calc(100%-2em)]", "overflow-hidden", "text-ellipsis", "whitespace-pre");
  });

  it("the trigger's path with one level above is the parent alone, cut at its end", () => {
    renderTree(europe);

    const trigger = getPickerTrigger("Europe");
    const line = trigger.querySelector("[data-project-path-line]");
    expect(line).toHaveAttribute("title", "Northwind Holding");
    expect(line?.querySelector("[data-project-path-far]")).toBeNull();
    expect(line?.querySelector("[data-project-path-parent]")).toHaveClass("min-w-0", "truncate");
    expect(trigger).toHaveAccessibleDescription("In Northwind Holding");
  });

  it("indents children under their parent, a pinned child staying there with its pin", async () => {
    renderTree(house, ["acme"]);
    fireEvent.click(getPickerTrigger("House move"));
    await screen.findByRole("option", { name: "Acme Ltd" });

    const rows = screen
      .getAllByRole("option")
      .filter((option) => option.hasAttribute("data-project-tree-depth"))
      .map((option) => [option.textContent, option.getAttribute("data-project-tree-depth")]);
    expect(rows).toEqual([
      ["House move", "0"],
      ["Northwind Holding", "0"],
      ["Beta GmbH", "1"],
      ["Europe", "1"],
      ["Acme Ltd", "2"],
    ]);
    // The mock's indent: 18px a level on the column's 9px inset, with the
    // hairline under the parent's avatar.
    const acmeRow = screen.getByRole("option", { name: "Acme Ltd" });
    expect(acmeRow).toHaveClass("pl-[45px]", "before:left-[35px]", "before:w-px");
    expect(screen.getByRole("option", { name: "Europe" })).toHaveClass("pl-[27px]", "before:left-[17px]");
    expect(acmeRow.querySelector("[data-project-pinned-mark]")).not.toBeNull();
    expect(screen.getByRole("option", { name: "House move" }).querySelector("[data-project-pinned-mark]")).toBeNull();
    // Acme is pinned but its group is not, so no separator splits the tree.
    expect(screen.queryByTestId("pinned-projects-separator")).not.toBeInTheDocument();
  });

  it("a search match shows with its ancestors", async () => {
    const many = Array.from({ length: 21 }, (_, index) => ({
      ...project,
      id: `filler-${index}`,
      name: `Filler ${index}`,
      parentId: null,
    }));
    state.value = {
      ...state.value,
      projects: [house, acme, beta, europe, g1, ...many],
      selectedProject: house,
      selectedProjectId: house.id,
      lastProjectId: house.id,
    };
    renderSelector();
    fireEvent.click(getPickerTrigger("House move"));
    fireEvent.change(await screen.findByPlaceholderText("Search projects..."), {
      target: { value: "acme" },
    });

    await waitFor(() =>
      expect(
        screen
          .getAllByRole("option")
          .filter((option) => option.hasAttribute("data-project-tree-depth"))
          .map((option) => option.textContent),
      ).toEqual(["Northwind Holding", "Europe", "Acme Ltd"]),
    );
  });

  // Seen on mai (2026-11-13): typing a nested project's name, then ArrowDown and Enter,
  // chose the top-level ancestor the search keeps above it ("Testing"), not
  // the project typed.
  it("ArrowDown from a search lands on the first match, past the ancestors it keeps above it", async () => {
    const many = Array.from({ length: 21 }, (_, index) => ({
      ...project,
      id: `filler-${index}`,
      name: `Filler ${index}`,
      parentId: null,
    }));
    const underBeta = { ...project, id: "acme-two", name: "Acme Two", parentId: "beta" };
    state.value = {
      ...state.value,
      projects: [house, acme, beta, europe, g1, underBeta, ...many],
      selectedProject: house,
      selectedProjectId: house.id,
      lastProjectId: house.id,
    };
    renderSelector();
    fireEvent.click(getPickerTrigger("House move"));
    const search = await screen.findByPlaceholderText("Search projects...");
    fireEvent.change(search, { target: { value: "acme" } });

    // The tree as the search leaves it: each match under the ancestors that say where it sits.
    const acmeLtd = await screen.findByRole("option", { name: "Acme Ltd" });
    expect(
      screen
        .getAllByRole("option")
        .filter((option) => option.hasAttribute("data-project-tree-depth"))
        .map((option) => option.textContent),
    ).toEqual(["Northwind Holding", "Beta GmbH", "Acme Two", "Europe", "Acme Ltd"]);
    const allProjects = screen.getByRole("option", { name: "All projects" });
    const acmeTwo = screen.getByRole("option", { name: "Acme Two" });
    // A search starts on All projects, as it always has.
    await waitFor(() => expect(allProjects).toHaveAttribute("data-selected", "true"));

    // An input method choosing characters keeps its arrow keys: nothing moves.
    fireEvent.keyDown(search, { key: "ArrowDown", isComposing: true });
    fireEvent.keyDown(search, { key: "ArrowDown", keyCode: 229 });
    expect(allProjects).toHaveAttribute("data-selected", "true");

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(acmeTwo).toHaveAttribute("data-selected", "true");
    expect(screen.getByRole("option", { name: "Northwind Holding" })).not.toHaveAttribute("data-selected", "true");

    // On to the next match, past the ancestor between them (Europe), and back.
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(acmeLtd).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(acmeTwo).toHaveAttribute("data-selected", "true");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(allProjects).toHaveAttribute("data-selected", "true");

    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith("acme-two");
    expect(state.value.setSelectedProjectId).toHaveBeenCalledTimes(1);
  });

  it("the ancestors a search keeps stay in the list and can still be chosen", async () => {
    const many = Array.from({ length: 21 }, (_, index) => ({
      ...project,
      id: `filler-${index}`,
      name: `Filler ${index}`,
      parentId: null,
    }));
    state.value = {
      ...state.value,
      projects: [house, acme, beta, europe, g1, ...many],
      selectedProject: house,
      selectedProjectId: house.id,
      lastProjectId: house.id,
    };
    renderSelector();
    fireEvent.click(getPickerTrigger("House move"));
    fireEvent.change(await screen.findByPlaceholderText("Search projects..."), {
      target: { value: "acme" },
    });

    const ancestor = await screen.findByRole("option", { name: "Europe" });
    expect(ancestor).not.toHaveAttribute("aria-disabled", "true");
    fireEvent.click(ancestor);
    expect(state.value.setSelectedProjectId).toHaveBeenCalledWith("europe");
  });
});
