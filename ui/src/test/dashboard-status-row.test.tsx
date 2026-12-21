/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import type { AutomationCard as AutomationCardModel } from "@/lib/automations";
import type { ProviderHealthSummary, ProviderUsageSummary } from "@/gateway/providerUsage";

const state = vi.hoisted(() => ({
  project: {} as Record<string, unknown>,
  feed: {} as AutomationsFeed,
  resources: {} as Record<string, unknown>,
  providerHealth: { data: { updatedAt: Date.now(), issues: [] }, loading: false } as {
    data: ProviderHealthSummary | null;
    loading: boolean;
  },
  providerUsage: { data: { updatedAt: Date.now(), providers: [] }, loading: false } as {
    data: ProviderUsageSummary | null;
    loading: boolean;
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => state.resources,
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderHealth: () => state.providerHealth,
  useProviderUsage: () => state.providerUsage,
}));

import { DashboardStatusRow } from "@/components/dashboard/DashboardStatusRow";
import { DashboardAlertCard } from "@/components/dashboard/DashboardAlertCard";
import { AlertTriangle } from "lucide-react";

const project = {
  id: "project-1",
  name: "Client Launch",
  description: "Launch work",
  avatar: { kind: "initials" as const },
  createdAt: "2026-07-11T00:00:00.000Z",
  updatedAt: "2026-07-12T00:00:00.000Z",
  counts: {
    agent: 5,
    workspace: 3,
    memory: 2,
    job: 7,
    flow: 4,
    scheduled_task: 6,
    contact_list: 1,
  },
};

function automationCard(overrides: Partial<AutomationCardModel>): AutomationCardModel {
  return {
    id: "job:job-1",
    kind: "job",
    bucket: "active",
    stateKey: "working",
    title: "Prepare launch",
    statusLabel: "Running",
    statusTone: "running",
    createdAtMs: Date.now(),
    agentIds: ["writer"],
    href: "/jobs/job-1",
    ...overrides,
  };
}

beforeEach(() => {
  state.project = {
    enabled: true,
    selectedProjectId: project.id,
    selectedProject: project,
    projects: [project],
    loading: false,
  };
  state.feed = {
    cards: [
      automationCard({}),
      automationCard({
        id: "job:job-2",
        stateKey: "needs_input",
        title: "Approve campaign",
        statusLabel: "Needs input",
        href: "/jobs/job-2",
      }),
    ],
    loading: false,
    hasMore: false,
    loadingMore: false,
    loadMore: vi.fn(),
    armedCronCount: 0,
  };
  state.resources = {
    data: {
      available: true,
      stale: false,
      agentsRunning: 4,
      lastReceivedAtMs: Date.now(),
      recent: [],
      snapshot: {
        v: 1,
        atMs: Date.now(),
        state: "ok",
        sampleIntervalMs: 10_000,
        cgroupMode: "v2",
        memory: {
          currentBytes: 1_000_000_000,
          workingSetBytes: 900_000_000,
          limitBytes: 2_000_000_000,
          fraction: 0.45,
        },
        cpu: { percent: 12.6, throttledPercent: 0, cpuLimit: 2 },
        activity: { activeTasks: 3, queuedTasks: 2 },
        topProcesses: [],
        projectedMsToLimit: null,
      },
    },
    loading: false,
    error: null,
  };
  state.providerHealth = { data: { updatedAt: Date.now(), issues: [] }, loading: false };
  state.providerUsage = { data: { updatedAt: Date.now(), providers: [] }, loading: false };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

function renderStatusRow() {
  return render(
    <MemoryRouter>
      <DashboardStatusRow feed={state.feed} />
    </MemoryRouter>,
  );
}

describe("DashboardStatusRow", () => {
  it("starts with the current project, with no instance card, and links every summary to its relevant surface", () => {
    renderStatusRow();

    // The instance's branding card left the row (operator, 2026-10-13).
    expect(screen.queryByRole("link", { name: "Open branding settings" })).not.toBeInTheDocument();

    const overview = screen.getByRole("region", { name: "Dashboard overview" });
    const overviewLinks = within(overview).getAllByRole("link");
    expect(overview).toHaveClass("[container-type:inline-size]", "[container-name:dashboard-overview]");
    expect(overview.firstElementChild).toHaveClass(
      "grid",
      "w-full",
      "justify-stretch",
      "grid-cols-1",
      "[@container_dashboard-overview_(min-width:34rem)]:grid-cols-2",
    );
    expect(overview.firstElementChild).not.toHaveClass("px-1");
    expect(overview.firstElementChild).toHaveClass(
      "[@container_dashboard-overview_(min-width:55rem)]:grid-cols-[minmax(15.25rem,1.35fr)_minmax(14.5rem,1fr)_minmax(10.75rem,1fr)_minmax(12rem,1.15fr)]",
    );
    // Responsive layout follows the overview container width, never viewport breakpoints.
    const overviewClasses = [overview, ...overview.querySelectorAll("[class]")].flatMap((el) =>
      (el.getAttribute("class") ?? "").split(/\s+/),
    );
    expect(overviewClasses.filter((cls) => /^(sm|md|lg|xl):/.test(cls))).toEqual([]);

    const currentProject = screen.getByRole("link", { name: "Open Client Launch project" });
    expect(overviewLinks[0]).toBe(currentProject);
    expect(currentProject).toHaveClass("min-w-0");
    expect(currentProject).toHaveClass("w-full");
    expect(currentProject).toHaveClass("transition-[border-color,box-shadow]");
    expect(currentProject).not.toHaveClass("hover:-translate-y-0.5");
    expect(currentProject).toHaveAttribute("href", "/project");
    expect(currentProject).toHaveTextContent("Current project");
    expect(currentProject).toHaveTextContent("Client Launch");
    expect(currentProject).toHaveTextContent("Launch work");
    expect(currentProject).toHaveTextContent("CL");
    expect(currentProject).toHaveTextContent("5 agents");
    expect(currentProject).toHaveTextContent("3 spaces");
    expect(currentProject).toHaveTextContent("17 automations");
    expect(within(currentProject).getByText("5 agents").parentElement).toHaveClass("flex-wrap");

    const live = screen.getByRole("link", { name: "Open Prepare launch" });
    expect(live).toHaveAttribute("href", "/jobs/job-1");
    const liveCard = live.parentElement;
    expect(liveCard).toHaveClass("transition-[border-color,box-shadow]");
    expect(liveCard).not.toHaveClass("hover:-translate-y-0.5");
    expect(liveCard).toHaveTextContent("4Agents");
    expect(liveCard).toHaveTextContent("1Jobs");
    // Running / queued share one line, so the three figures share a baseline.
    expect(liveCard).toHaveTextContent("3/ 2Commands");
    expect(liveCard).not.toHaveTextContent("queued");
    expect(screen.getByTitle("3 running, 2 queued")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open active agents" })).toHaveAttribute(
      "href",
      "/manage/active-agents/by-project",
    );
    expect(screen.getByRole("link", { name: "Open Prepare launch job" })).toHaveAttribute(
      "href",
      "/jobs/job-1",
    );
    expect(screen.getByRole("link", { name: "Open commands: 3 active, 2 queued" })).toHaveAttribute(
      "href",
      "/manage/active-agents/by-project",
    );

    const attention = screen.getByRole("link", { name: "Open Approve campaign" });
    expect(attention).toHaveAttribute("href", "/jobs/job-2");
    const attentionCard = attention.parentElement;
    expect(attentionCard).toHaveTextContent("1WorkApprove campaign");
    expect(attentionCard).toHaveTextContent("0Accounts");

    const systemTitle = screen.getByRole("link", { name: "Open system resources" });
    expect(systemTitle).toHaveAttribute("href", "/admin/resources");
    // CPU and Memory deep-link to their own sections on the Resources page.
    expect(screen.getByRole("link", { name: "Open CPU history" }))
      .toHaveAttribute("href", "/admin/resources#cpu");
    expect(screen.getByRole("link", { name: "Open memory history" }))
      .toHaveAttribute("href", "/admin/resources#memory");
    // Metric links make the card a wrapper around the title link, so the
    // card's own layout classes now sit on that wrapper.
    const system = systemTitle.parentElement as HTMLElement;
    expect(system).toHaveClass("w-full");
    expect(system).not.toHaveClass("sm:col-span-2");
    expect(system).toHaveTextContent("13%CPU");
    expect(system).toHaveTextContent("45%Memory");
    expect(system).toHaveTextContent("OkState");
    expect(within(system).getByText("13%")).toHaveClass("whitespace-nowrap");
    expect(within(system).getByText("45%")).toHaveClass("whitespace-nowrap");
    expect(within(system).getByText("45%")).not.toHaveClass("truncate");
    for (const title of ["Live work", "Needs attention", "System resources"]) {
      expect(screen.getByText(title)).not.toHaveClass("truncate");
    }
    for (const label of ["Agents", "Jobs", "Commands"]) {
      const metricLabel = within(liveCard as HTMLElement).getByText(label);
      expect(metricLabel).not.toHaveClass("truncate");
      expect(metricLabel).toHaveClass("whitespace-nowrap");
    }
    for (const chevron of overview.querySelectorAll(".lucide-chevron-right")) {
      expect(chevron).not.toHaveClass("group-hover:translate-x-0.5");
    }
  });

  it("uses the active overview when more than one live item is available", () => {
    state.feed.cards = [
      automationCard({}),
      automationCard({
        id: "flow:flow-1",
        kind: "flow",
        title: "Publish campaign",
        href: "/manage/flows/flow-1",
      }),
    ];

    renderStatusRow();

    expect(screen.getByRole("link", { name: "Show running work" })).toHaveAttribute(
      "href",
      "/dashboard?status=active",
    );
    expect(screen.getByRole("link", { name: "Open work needing attention" }))
      .toHaveTextContent("0Work");
  });

  it("includes provider account failures in Needs attention", () => {
    state.feed.cards = [automationCard({})];
    state.providerHealth = {
      data: {
        updatedAt: Date.now(),
        issues: [{
          profileId: "zai:default",
          provider: "zai",
          label: "default",
          credentialType: "api_key",
          source: "disabled",
          until: Date.now() + 60_000,
          reason: "billing",
          severity: "error",
          title: "Z.AI balance exhausted",
          message: "Add credits.",
          action: "add_credits",
          actionLabel: "Add Z.AI credits",
          attention: true,
        }],
      },
      loading: false,
    };
    state.providerUsage = { data: null, loading: true };

    renderStatusRow();

    expect(screen.getByRole("link", { name: "Open provider issue: Z.AI balance exhausted" }))
      .toHaveAttribute("href", "/admin/accounts");
    expect(screen.getByRole("link", { name: "Open accounts needing attention" }))
      .toHaveTextContent("1Accounts");
    expect(screen.getByRole("link", { name: "Open accounts needing attention" }))
      .not.toHaveTextContent("Z.AI balance exhausted");
  });

  it("links aggregate jobs and runtime commands to their respective live views", () => {
    state.feed.cards = [
      automationCard({}),
      automationCard({
        id: "job:job-3",
        title: "Review launch",
        href: "/jobs/job-3",
      }),
    ];

    renderStatusRow();

    expect(screen.getByRole("link", { name: "Open active jobs" })).toHaveAttribute(
      "href",
      "/jobs/view/active",
    );
    expect(screen.getByRole("link", { name: "Open commands: 3 active, 2 queued" })).toHaveAttribute(
      "href",
      "/manage/active-agents/by-project",
    );
  });

  it("omits the project description row when no description exists", () => {
    state.project = {
      ...state.project,
      selectedProject: { ...project, description: null },
    };

    renderStatusRow();

    const currentProject = screen.getByRole("link", { name: "Open Client Launch project" });
    expect(currentProject).not.toHaveTextContent("No project description");
    expect(currentProject.querySelector("p")).toBeNull();
  });

  it("puts warning cards after the status cards in the same grid, two columns wide (B70 follow-up)", () => {
    render(
      <MemoryRouter>
        <DashboardStatusRow feed={state.feed}>
          <DashboardAlertCard
            tone="warning"
            icon={AlertTriangle}
            label="Engram"
            ariaLabel="Engram coordinator status"
            href="/admin/engram"
            title="Engram is in safety cooldown"
            description="New sleep runs are paused."
          />
        </DashboardStatusRow>
      </MemoryRouter>,
    );

    const grid = screen.getByRole("region", { name: "Dashboard overview" }).firstElementChild as HTMLElement;
    const warning = screen.getByRole("alert", { name: "Engram coordinator status" });
    expect(warning.parentElement).toBe(grid);
    expect(grid.lastElementChild).toBe(warning);
    expect(warning).toHaveClass(
      "min-h-36",
      "rounded-2xl",
      "[@container_dashboard-overview_(min-width:34rem)]:col-span-2",
      "border-l-warning",
    );
    expect(within(warning).getByRole("link", { name: "Engram is in safety cooldown" })).toHaveAttribute("href", "/admin/engram");
  });

  it("names the scope instead of a project when All projects is chosen", () => {
    state.project = { ...state.project, allProjects: true, selectedProject: null };
    renderStatusRow();

    const card = screen.getByRole("region", { name: "All projects" });
    expect(within(card).getByRole("heading", { name: "All projects" })).toHaveClass("text-destructive");
    expect(card).toHaveTextContent("Everything across every project");
    expect(card).not.toHaveTextContent("agents");
    expect(screen.queryByText("Current project")).not.toBeInTheDocument();
    expect(within(card).queryByRole("link")).toBeNull();
  });

  it("keeps the current project card when Projects is off, whatever the scope says", () => {
    state.project = { ...state.project, enabled: false, allProjects: true };
    renderStatusRow();
    expect(screen.queryByRole("region", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByText("Current project")).toBeInTheDocument();
  });

  it("uses singular labels for a count of 1 and plural labels for 0 or loading on the Current project card", () => {
    state.project = {
      ...state.project,
      selectedProject: {
        ...project,
        counts: {
          ...project.counts,
          agent: 1,
          workspace: 1,
          job: 1,
          flow: 0,
          scheduled_task: 0,
        },
      },
    };
    const { rerender } = renderStatusRow();

    const currentProject = screen.getByRole("link", { name: "Open Client Launch project" });
    expect(within(currentProject).getByText("1 agent")).toBeInTheDocument();
    expect(within(currentProject).getByText("1 space")).toBeInTheDocument();
    expect(within(currentProject).getByText("1 automation")).toBeInTheDocument();

    state.project = {
      ...state.project,
      selectedProject: {
        ...project,
        counts: {
          ...project.counts,
          agent: 0,
          workspace: 0,
          job: 0,
          flow: 0,
          scheduled_task: 0,
        },
      },
    };
    rerender(
      <MemoryRouter>
        <DashboardStatusRow feed={state.feed} />
      </MemoryRouter>,
    );
    expect(within(currentProject).getByText("0 agents")).toBeInTheDocument();
    expect(within(currentProject).getByText("0 spaces")).toBeInTheDocument();
    expect(within(currentProject).getByText("0 automations")).toBeInTheDocument();

    state.project = {
      ...state.project,
      loading: true,
    };
    rerender(
      <MemoryRouter>
        <DashboardStatusRow feed={state.feed} />
      </MemoryRouter>,
    );
    expect(within(currentProject).getByText("– agents")).toBeInTheDocument();
    expect(within(currentProject).getByText("– spaces")).toBeInTheDocument();
    expect(within(currentProject).getByText("– automations")).toBeInTheDocument();
  });
});
