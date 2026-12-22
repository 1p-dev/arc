import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageView, type PageAppRenderProps } from "./PageView";
import { buildDefaultDashboardPage, type AppPage } from "./page-types";

describe("PageView", () => {
  afterEach(() => {
    cleanup();
  });

  it("shows the empty state text without dead buttons when there are 0 items", () => {
    const emptyPage: AppPage = { id: "reading", title: "Reading", onMenu: true, items: [] };
    render(<PageView page={emptyPage} onSelectItem={vi.fn()} />);

    expect(screen.getByText("No tabs yet")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add a tab" })).toBeNull();
    expect(screen.queryByRole("button", { name: /edit page/i })).toBeNull();
    expect(document.querySelector("[data-tab-header-tabs]")).toBeNull();
  });

  it("shows the single item alone with no tab row and no dead buttons when there is 1 item", () => {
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
    expect(screen.queryByRole("button", { name: /edit page/i })).toBeNull();
  });

  it("renders ResponsiveTabHeader with no unwired action buttons, shares one Live arc frame across views, keeps visited tabs mounted, and shows reported counts", () => {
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

    // Tab strip renders all 5 tabs and no dead + / ⋯ action buttons yet.
    for (const label of ["Dashboard", "Activity", "Organization", "Tasks", "Decisions"]) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: "Add a tab" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit page" })).toBeNull();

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

  it("wires + and ⋯ action buttons when handlers are supplied, including the empty-state Add a tab button", () => {
    const onAddTab = vi.fn();
    const onEditPage = vi.fn();
    const emptyPage: AppPage = { id: "reading", title: "Reading", onMenu: true, items: [] };
    const { rerender } = render(
      <PageView page={emptyPage} onSelectItem={vi.fn()} onAddTab={onAddTab} onEditPage={onEditPage} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Add a tab" }));
    expect(onAddTab).toHaveBeenCalledTimes(1);

    const multiPage = buildDefaultDashboardPage(true);
    rerender(
      <PageView
        page={multiPage}
        activeItemId="dashboard"
        onSelectItem={vi.fn()}
        onAddTab={onAddTab}
        onEditPage={onEditPage}
        renderArcPage={() => <div />}
        renderApp={() => <div />}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add a tab" }));
    expect(onAddTab).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Edit page" }));
    expect(onEditPage).toHaveBeenCalledTimes(1);
  });

  it("mounts eager slots hidden on first load so the Tasks count shows before any Live arc tab is visited", () => {
    const page = buildDefaultDashboardPage(true);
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
        onSelectItem={vi.fn()}
        eagerSlotKeys={["app:arc/arc-live:project"]}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );

    // Live arc frame mounted hidden right away on Dashboard load, before visiting any Live arc tab.
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("shared-live-arc").closest("[data-page-slot]")).toHaveClass("hidden");
    expect(screen.getByTestId("real-dashboard").closest("[data-page-slot]")).not.toHaveClass("hidden");

    // Reporting the Tasks count immediately updates the Tasks tab while still on Dashboard.
    act(() => {
      latestAppProps?.onCount("tasks", 12);
    });
    expect(screen.getByRole("button", { name: /Tasks/ }).textContent).toBe("Tasks12");

    // Switching to Tasks reuses the already-mounted frame without remounting.
    rerender(
      <PageView
        page={page}
        activeItemId="tasks"
        onSelectItem={vi.fn()}
        eagerSlotKeys={["app:arc/arc-live:project"]}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    expect(appMounts).toBe(1);
    expect(screen.getByTestId("shared-live-arc")).toHaveAttribute("data-active", "tasks");
    expect(screen.getByTestId("shared-live-arc").closest("[data-page-slot]")).not.toHaveClass("hidden");
  });

  it("switches the Dashboard tab bar when a shared Live arc frame reports moving to Tasks or Decisions, without bouncing stale views or hidden slots", () => {
    const page = buildDefaultDashboardPage(true);
    const onSelectItem = vi.fn();
    let latestAppProps: PageAppRenderProps | null = null;

    function FakeLiveArc(props: PageAppRenderProps) {
      latestAppProps = props;
      return <div data-testid="shared-live-arc" data-active={props.activeView ?? ""} />;
    }

    const { rerender } = render(
      <PageView
        page={page}
        activeItemId="activity"
        onSelectItem={onSelectItem}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );

    // Clicking a filed task inside Activity reports ?tab=tasks&single=1 -> switches host tab to Tasks.
    act(() => {
      latestAppProps?.onView?.("?chat=agent:main:lead&tab=tasks&single=1");
    });
    expect(onSelectItem).toHaveBeenCalledWith("tasks");

    rerender(
      <PageView
        page={page}
        activeItemId="tasks"
        onSelectItem={onSelectItem}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );

    // Clicking a filed decision reports ?tab=decisions&single=1 -> switches host tab to Decisions.
    act(() => {
      latestAppProps?.onView?.("?chat=agent:main:lead&tab=decisions&single=1");
    });
    expect(onSelectItem).toHaveBeenCalledWith("decisions");

    rerender(
      <PageView
        page={page}
        activeItemId="decisions"
        onSelectItem={onSelectItem}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );

    // Operator switches back to Activity in the host tab bar; a stale onView echoing "decisions" must NOT bounce them back.
    onSelectItem.mockClear();
    rerender(
      <PageView
        page={page}
        activeItemId="activity"
        onSelectItem={onSelectItem}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    act(() => {
      latestAppProps?.onView?.("?chat=agent:main:lead&tab=decisions&single=1");
    });
    expect(onSelectItem).not.toHaveBeenCalled();

    // While the shared frame is hidden behind the Dashboard home tab, onView never steals focus away from Dashboard.
    rerender(
      <PageView
        page={page}
        activeItemId="dashboard"
        onSelectItem={onSelectItem}
        underCorner
        renderArcPage={() => <div data-testid="real-dashboard" />}
        renderApp={(props) => <FakeLiveArc {...props} />}
      />,
    );
    act(() => {
      latestAppProps?.onView?.("?chat=agent:main:lead&tab=tasks&single=1");
    });
    expect(onSelectItem).not.toHaveBeenCalled();
  });
});
