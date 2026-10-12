/** @vitest-environment jsdom */

import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import type { AutomationCard as AutomationCardModel } from "@/lib/automations";
import type { ProviderHealthSummary, ProviderUsageSummary } from "@/gateway/providerUsage";

const state = vi.hoisted(() => ({
  site: {} as {
    settings: {
      siteName: string;
      siteDescription: string;
      siteLogoDataUrl?: string;
    };
    siteLogoUrl?: string;
  },
  project: {} as Record<string, unknown>,
  feed: {} as AutomationsFeed,
  resources: {} as Record<string, unknown>,
  agents: [] as Array<Record<string, unknown>>,
  providerHealth: { data: { updatedAt: Date.now(), issues: [] }, loading: false } as {
    data: ProviderHealthSummary | null;
    loading: boolean;
  },
  providerUsage: { data: { updatedAt: Date.now(), providers: [] }, loading: false } as {
    data: ProviderUsageSummary | null;
    loading: boolean;
  },
}));

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => state.site,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => state.project,
}));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => state.resources,
  useAgentsMonitor: () => ({ data: { agents: state.agents }, loading: false, error: null }),
}));
vi.mock("@/hooks/useAgentUsage", () => ({
  useAgentUsage: () => ({ usage: {} }),
  rankAgentsByUsage: (agents: Array<Record<string, unknown>>) => agents,
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgents: (agents: Array<Record<string, unknown>>) => agents,
  useProjectScopedAgentsState: (agents: Array<Record<string, unknown>>) => ({
    agents,
    ready: true,
  }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderHealth: () => state.providerHealth,
  useProviderUsage: () => state.providerUsage,
}));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: vi.fn(),
}));

import { AgentRow } from "@/components/dashboard/AgentRow";
import { DashboardStatusRow } from "@/components/dashboard/DashboardStatusRow";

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
  state.site = {
    settings: {
      siteName: "Northstar",
      siteDescription: "Move the work that matters",
      siteLogoDataUrl: "data:image/png;base64,fallback",
    },
    siteLogoUrl: "https://example.test/wide-logo.png",
  };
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
  state.agents = [{
    id: "writer",
    name: "Writer",
    profile: { description: "Writes launch copy" },
  }];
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
  it("shows wide branding and links every summary to its relevant surface", () => {
    renderStatusRow();

    const branding = screen.getByRole("link", { name: "Open branding settings" });
    expect(branding).toHaveAttribute("href", "/admin/branding");
    expect(within(branding).getByRole("img", { name: "Northstar" })).toHaveClass(
      "h-auto",
      "w-full",
      "max-h-24",
      "max-w-full",
      "object-contain",
    );
    expect(within(branding).getByText("Move the work that matters")).toBeInTheDocument();

    const overview = screen.getByRole("region", { name: "Dashboard overview" });
    const overviewLinks = within(overview).getAllByRole("link");
    expect(overview.firstElementChild).toHaveClass(
      "grid",
      "w-full",
      "justify-stretch",
      "grid-cols-1",
      "sm:grid-cols-2",
      "lg:grid-cols-3",
    );
    expect(overview.firstElementChild).not.toHaveClass("px-1");
    expect(overview.firstElementChild).toHaveClass(
      "2xl:grid-cols-[fit-content(16rem)_minmax(0,1.35fr)_minmax(16rem,1fr)_minmax(9rem,1fr)_minmax(12rem,1.2fr)]",
    );
    expect(overviewLinks[0]).toBe(branding);
    expect(branding).toHaveClass("min-w-0");
    expect(branding).toHaveClass("w-full");
    expect(branding).toHaveClass("2xl:w-fit", "2xl:max-w-[16rem]");
    expect(branding).toHaveClass("transition-[border-color,box-shadow]");
    expect(branding).not.toHaveClass("hover:-translate-y-0.5");

    const currentProject = screen.getByRole("link", { name: "Open Client Launch project" });
    expect(overviewLinks[1]).toBe(currentProject);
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

    const live = screen.getByRole("link", { name: "Open Prepare launch" });
    expect(live).toHaveAttribute("href", "/jobs/job-1");
    const liveCard = live.parentElement;
    expect(liveCard).toHaveClass("transition-[border-color,box-shadow]");
    expect(liveCard).not.toHaveClass("hover:-translate-y-0.5");
    expect(liveCard).toHaveTextContent("4Agents");
    expect(liveCard).toHaveTextContent("1Jobs");
    expect(liveCard).toHaveTextContent("3Commands2 queued");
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
    expect(attentionCard).toHaveTextContent("1AutomationsApprove campaign");
    expect(attentionCard).toHaveTextContent("0Providers");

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
    expect(system).toHaveClass(
      "w-full",
      "sm:col-span-2",
      "lg:col-span-2",
      "2xl:col-span-1",
    );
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

    expect(screen.getByRole("link", { name: "Open active automations" })).toHaveAttribute(
      "href",
      "/automations/active",
    );
    expect(screen.getByRole("link", { name: "Open automations needing attention" }))
      .toHaveTextContent("0Automations");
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
      .toHaveAttribute("href", "/admin/providers");
    expect(screen.getByRole("link", { name: "Open providers needing attention" }))
      .toHaveTextContent("1Providers");
    expect(screen.getByRole("link", { name: "Open providers needing attention" }))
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
});

describe("AgentRow", () => {
  it("uses compact cards without the old View all header", () => {
    render(
      <MemoryRouter>
        <AgentRow />
      </MemoryRouter>,
    );

    expect(screen.queryByText("View all")).not.toBeInTheDocument();
    const agentButton = screen.getByRole("button", { name: /Writer/i });
    expect(agentButton.parentElement).toHaveClass("overflow-x-auto");
    expect(agentButton.parentElement).not.toHaveClass("-mx-4", "px-4");
    expect(agentButton).toHaveClass("min-w-40", "flex-1");
    expect(agentButton.firstElementChild).toHaveClass("min-w-40", "w-full", "transition-shadow");
    expect(agentButton.firstElementChild).not.toHaveClass("transition-all");
    expect(screen.getByRole("button", { name: "Scroll agents left" })).toHaveClass(
      "-left-[18px]",
    );
    expect(screen.getByRole("button", { name: "Scroll agents right" })).toHaveClass(
      "-right-[18px]",
    );
    expect(within(agentButton).getByRole("img", { name: "Writer" })).toHaveClass(
      "h-14",
      "w-14",
    );
  });
});
