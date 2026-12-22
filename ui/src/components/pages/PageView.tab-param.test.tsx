import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageView } from "./PageView";
import { buildDefaultDashboardPage, buildPageAppQuery, readPageTabParam, type AppPage } from "./page-types";

describe("PageView route ?tab= forwarding", () => {
  afterEach(() => {
    cleanup();
  });

  it("forwards initialTab to whole-app items without single=1, updates activeView in place, and never overrides a declared view", () => {
    expect(buildPageAppQuery(null, null, "tasks")).toBe("?tab=tasks");
    expect(buildPageAppQuery(null, "agent:main:arc", "tasks")).toBe("?chat=agent%3Amain%3Aarc&tab=tasks");
    expect(buildPageAppQuery("activity", null, "tasks")).toBe("?tab=activity&single=1");
    expect(buildPageAppQuery(null, null, null)).toBe("");

    expect(readPageTabParam("?tab=tasks")).toBe("tasks");
    expect(readPageTabParam("?chat=x&tab=decisions")).toBe("decisions");
    expect(readPageTabParam("?tab=   ")).toBeNull();
    expect(readPageTabParam("?tab=tasks\nfoo")).toBeNull();
    expect(readPageTabParam("")).toBeNull();

    const liveArcPage: AppPage = {
      id: "arc-live",
      title: "Live arc",
      onMenu: true,
      items: [
        {
          id: "arc-live",
          title: "Live arc",
          scope: "project",
          what: { kind: "app", ref: { source: "arc", name: "arc-live" } },
        },
      ],
    };

    const { rerender } = render(
      <PageView
        page={liveArcPage}
        initialTab="tasks"
        onSelectItem={vi.fn()}
        renderApp={(props) => (
          <div
            data-testid="whole-arc-live"
            data-initial-view={props.initialView ?? ""}
            data-initial-tab={props.initialTab ?? ""}
            data-active-view={props.activeView ?? ""}
          />
        )}
      />,
    );

    const frame = screen.getByTestId("whole-arc-live");
    expect(frame).toHaveAttribute("data-initial-view", "");
    expect(frame).toHaveAttribute("data-initial-tab", "tasks");
    expect(frame).toHaveAttribute("data-active-view", "tasks");

    // Navigating to a different ?tab= while already mounted updates activeView without losing initialTab.
    rerender(
      <PageView
        page={liveArcPage}
        initialTab="decisions"
        onSelectItem={vi.fn()}
        renderApp={(props) => (
          <div
            data-testid="whole-arc-live"
            data-initial-view={props.initialView ?? ""}
            data-initial-tab={props.initialTab ?? ""}
            data-active-view={props.activeView ?? ""}
          />
        )}
      />,
    );
    expect(frame).toHaveAttribute("data-initial-tab", "tasks");
    expect(frame).toHaveAttribute("data-active-view", "decisions");

    // Clearing ?tab= resets activeView to null so navigating back to ?tab=tasks later triggers showView again.
    rerender(
      <PageView
        page={liveArcPage}
        initialTab={null}
        onSelectItem={vi.fn()}
        renderApp={(props) => (
          <div
            data-testid="whole-arc-live"
            data-initial-view={props.initialView ?? ""}
            data-initial-tab={props.initialTab ?? ""}
            data-active-view={props.activeView ?? ""}
          />
        )}
      />,
    );
    expect(frame).toHaveAttribute("data-active-view", "");

    // On a declared-view tab (Dashboard's Activity), initialTab never overrides what.view.
    cleanup();
    const dash = buildDefaultDashboardPage(true);
    render(
      <PageView
        page={dash}
        activeItemId="activity"
        initialTab="tasks"
        onSelectItem={vi.fn()}
        renderArcPage={() => <div />}
        renderApp={(props) => (
          <div
            data-testid="declared-arc-live"
            data-initial-view={props.initialView ?? ""}
            data-initial-tab={props.initialTab ?? ""}
            data-active-view={props.activeView ?? ""}
          />
        )}
      />,
    );
    const declared = screen.getByTestId("declared-arc-live");
    expect(declared).toHaveAttribute("data-initial-view", "activity");
    expect(declared).toHaveAttribute("data-initial-tab", "");
    expect(declared).toHaveAttribute("data-active-view", "activity");
  });
});
