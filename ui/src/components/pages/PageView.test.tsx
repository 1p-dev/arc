import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setCornerPageSlot } from "@/components/shell/corner-page-slot";
import { PageView, type PageAppRenderProps } from "./PageView";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";

describe("PageView", () => {
  afterEach(() => {
    cleanup();
    setCornerPageSlot(null);
  });

  it("shows the empty state with disabled Add a tab and corner menu when there are 0 items", () => {
    const corner = document.createElement("div");
    document.body.appendChild(corner);
    setCornerPageSlot(corner);
    try {
      const emptyPage: AppPage = { id: "reading", title: "Reading", onMenu: true, items: [] };
      render(<PageView page={emptyPage} onSelectItem={vi.fn()} />);

      expect(screen.getByText("No tabs yet")).toBeInTheDocument();
      const addButton = screen.getByRole("button", { name: "Add a tab" });
      expect(addButton).toBeDisabled();
      expect(document.querySelector("[data-tab-header-tabs]")).toBeNull();
      const cornerButton = corner.querySelector('button[aria-label="Reading: edit page"]') as HTMLButtonElement | null;
      expect(cornerButton).not.toBeNull();
      expect(cornerButton?.disabled).toBe(true);
    } finally {
      corner.remove();
    }
  });

  it("shows the single item alone with no tab row and a disabled corner menu when there is 1 item", () => {
    const corner = document.createElement("div");
    document.body.appendChild(corner);
    setCornerPageSlot(corner);
    try {
      const singlePage: AppPage = {
        id: "spend",
        title: "Spend",
        onMenu: true,
        items: [
          {
            id: "spend",
            title: "Spend",
            scope: "project",
            what: { kind: "app", ref: { source: "arc", name: "spend-app" } },
          },
        ],
      };
      const renderApp = vi.fn(({ appRef }: PageAppRenderProps) => (
        <div data-testid="single-app">{appRef.name}</div>
      ));
      render(<PageView page={singlePage} onSelectItem={vi.fn()} renderApp={renderApp} />);

      expect(document.querySelector("[data-tab-header-tabs]")).toBeNull();
      expect(screen.getByTestId("single-app")).toHaveTextContent("spend-app");
      const cornerButton = corner.querySelector('button[aria-label="Spend: edit page"]') as HTMLButtonElement | null;
      expect(cornerButton).not.toBeNull();
      expect(cornerButton?.disabled).toBe(true);
    } finally {
      corner.remove();
    }
  });

  it("renders ResponsiveTabHeader with disabled + and ⋯, shares one Live arc frame across views, keeps visited tabs mounted, and shows reported counts", () => {
    const page = buildDefaultDashboardPage(true);
    const onSelectItem = vi.fn();
    const onAppCount = vi.fn();
    let appMounts = 0;
    let latestAppProps: PageAppRenderProps | null = null;

    function FakeLiveArc(props: PageAppRenderProps) {
      latestAppProps = props;
      useEffect(() => {
        appMounts += 1;
      }, []);
      return (
        <div data-testid="shared-live-arc" data-initial={props.initialView ?? ""} data-active={props.activeView ?? ""} />
      );
    }

    const { rerender } = render(
      <PageView
        page={page}
        activeItemId="dashboard"
        onSelectItem={onSelectItem}
        onAppCount={onAppCount}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );

    // Tab strip renders all 5 tabs and disabled + / ⋯ actions with accessible names.
    for (const label of ["Dashboard", "Activity", "Organization", "Tasks", "Decisions"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "Add a tab" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Edit page" })).toBeDisabled();

    // Under corner puts md:pt-14 on the header wrapper and does not set data-first-header-row.
    const headerWrapper = document.querySelector("[data-page-view] > div") as HTMLElement;
    expect(headerWrapper.className).toContain("md:pt-14");
    expect(headerWrapper.hasAttribute("data-first-header-row")).toBe(false);

    // On Dashboard tab, DashboardHome is mounted and Live arc has not mounted yet.
    expect(screen.getByTestId("real-dashboard")).toBeInTheDocument();
    expect(screen.queryByTestId("shared-live-arc")).toBeNull();
    expect(appMounts).toBe(0);

    // Clicking Activity notifies onSelectItem.
    fireEvent.click(screen.getByRole("button", { name: "Activity" }));
    expect(onSelectItem).toHaveBeenCalledWith("activity");

    // Switching to Activity mounts the shared Live arc frame once, keeping Dashboard mounted but hidden.
    rerender(
      <PageView
        page={page}
        activeItemId="activity"
        onSelectItem={onSelectItem}
        onAppCount={onAppCount}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("shared-live-arc")).toHaveAttribute("data-initial", "activity");
    expect(screen.getByTestId("shared-live-arc")).toHaveAttribute("data-active", "activity");
    expect(screen.getByTestId("real-dashboard").closest("[data-page-slot]")).toHaveClass("hidden");

    // Switching to Tasks keeps the same frame mounted (still 1 mount) and updates activeView.
    rerender(
      <PageView
        page={page}
        activeItemId="tasks"
        onSelectItem={onSelectItem}
        onAppCount={onAppCount}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("shared-live-arc")).toHaveAttribute("data-initial", "activity");
    expect(screen.getByTestId("shared-live-arc")).toHaveAttribute("data-active", "tasks");

    // Live arc reports a count for Tasks; host renders it on the Tasks tab and clears it when 0.
    act(() => {
      latestAppProps?.onCount("tasks", 14);
    });
    expect(screen.getByRole("button", { name: /Tasks/ }).textContent).toBe("Tasks14");
    expect(screen.getByRole("button", { name: "Activity" }).textContent).toBe("Activity");
    expect(onAppCount).toHaveBeenCalledWith({ source: "arc", name: "arc-live" }, "tasks", 14);

    // Non-tab counts like "arc" are forwarded to onAppCount without adding a badge to any tab.
    act(() => {
      latestAppProps?.onCount("arc", 0);
    });
    expect(onAppCount).toHaveBeenLastCalledWith({ source: "arc", name: "arc-live" }, "arc", 0);

    act(() => {
      latestAppProps?.onCount("tasks", 0);
    });
    expect(screen.getByRole("button", { name: "Tasks" }).textContent).toBe("Tasks");

    // Switching back to Dashboard hides the shared frame without unmounting it.
    rerender(
      <PageView
        page={page}
        activeItemId="dashboard"
        onSelectItem={onSelectItem}
        onAppCount={onAppCount}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("shared-live-arc").closest("[data-page-slot]")).toHaveClass("hidden");
    expect(screen.getByTestId("real-dashboard").closest("[data-page-slot]")).not.toHaveClass("hidden");
  });

  it("marks non-Dashboard multi-tab pages with data-first-header-row instead of md:pt-14", () => {
    const page: AppPage = {
      id: "ops",
      title: "Ops",
      onMenu: true,
      items: [
        { id: "a", title: "Alpha", scope: "project", what: { kind: "app", ref: { source: "arc", name: "alpha" } } },
        { id: "b", title: "Beta", scope: "project", what: { kind: "app", ref: { source: "arc", name: "beta" } } },
      ],
    };
    render(
      <PageView
        page={page}
        activeItemId="a"
        onSelectItem={vi.fn()}
        renderApp={({ appRef }) => <div>{appRef.name}</div>}
      />,
    );
    const headerWrapper = document.querySelector("[data-page-view] > div") as HTMLElement;
    expect(headerWrapper.hasAttribute("data-first-header-row")).toBe(true);
    expect(headerWrapper.className).not.toContain("md:pt-14");
  });
});
