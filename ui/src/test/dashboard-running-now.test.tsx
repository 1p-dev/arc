/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AutomationsFeed } from "@/hooks/useAutomationsFeed";
import type { ActiveAgentConversation, TurnQueueInfo } from "@/hooks/useActiveAgentConversations";
import type { AutomationCard } from "@/lib/automations";

const state = vi.hoisted(() => ({
  conversations: [] as ActiveAgentConversation[],
  queue: null as TurnQueueInfo | null,
  agents: [] as Array<Record<string, unknown>>,
  stopConversation: vi.fn(async () => undefined),
  cancelJob: vi.fn(async () => ({ ok: true as const })),
}));

vi.mock("@/hooks/useActiveAgentConversations", () => ({
  useActiveAgentConversations: () => ({
    conversations: state.conversations,
    queue: state.queue,
    resources: null,
    loading: false,
    error: null,
    stoppingSessionKey: null,
    pausingQueue: false,
    refresh: vi.fn(),
    stopConversation: state.stopConversation,
    setQueuePaused: vi.fn(),
  }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents: state.agents }, loading: false, error: null }),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useJobsApi: () => ({ cancelJob: state.cancelJob }),
}));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: (agent: { id: string }) => `/avatars/${agent.id}.png`,
  handleAvatarError: () => undefined,
}));

import { RunningNow } from "@/components/dashboard/RunningNow";

const NOW = Date.now();

function card(overrides: Partial<AutomationCard>): AutomationCard {
  return {
    id: "job:j1",
    kind: "job",
    bucket: "active",
    stateKey: "working",
    title: "Lisbon trip",
    statusLabel: "Running",
    statusTone: "running",
    createdAtMs: NOW - 60_000,
    startedAtMs: NOW - 60_000,
    agentIds: ["wanda"],
    href: "/jobs/j1",
    sourceId: "j1",
    progress: { done: 4, total: 9, unit: "tasks", current: "Compare hotels" },
    ...overrides,
  };
}

function conversation(sessionKey: string, title: string, projectId = "p1"): ActiveAgentConversation {
  return {
    sessionKey,
    sessionId: sessionKey,
    agentId: /^agent:([^:]+):/.exec(sessionKey)?.[1] ?? "mai",
    projectId,
    startedAt: NOW - 30_000,
    runs: [],
    session: { title } as ActiveAgentConversation["session"],
    latestLine: null,
    liveText: "Searching the web",
    liveUpdatedAt: NOW,
  };
}

function feed(cards: AutomationCard[]): AutomationsFeed {
  return { cards, loading: false, hasMore: false, loadingMore: false, loadMore: vi.fn(), armedCronCount: 0 };
}

function renderRunning(cards: AutomationCard[], projectId: string | undefined = undefined) {
  return render(
    <MemoryRouter>
      <RunningNow feed={feed(cards)} projectId={projectId} />
    </MemoryRouter>,
  );
}

function rowNames(): string[] {
  const list = screen.getByRole("list", { name: "Running now" });
  return within(list).getAllByRole("listitem").map((item) => within(item).getAllByRole("link")[0].textContent ?? "");
}

beforeEach(() => {
  state.conversations = [];
  state.queue = null;
  state.agents = [{ id: "mai", name: "Mai" }, { id: "wanda", name: "Wanda" }, { id: "peer", name: "Planner", executionKind: "a2a" }];
  state.stopConversation.mockClear();
  state.cancelJob.mockClear();
});
afterEach(cleanup);

describe("Running now", () => {
  it("lists agents, jobs and the queue in one table, waiting work first and the queue last", () => {
    state.conversations = [
      conversation("agent:mai:main", "Weekly meal plan"),
      // A job worker and a scheduled run are drawn by their own rows.
      conversation("agent:main:subagent:job-j1-r1", "Worker turn"),
      conversation("agent:mai:cron:triage:run:1", "Cron turn"),
    ];
    state.queue = {
      budget: 2, reservedInteractive: 0, executing: { total: 2, interactive: 1, background: 1 }, backgroundHeld: false, holds: [],
      waiting: [{ class: "interactive", sessionKey: "agent:mai:other", enqueuedAtMs: NOW, position: 1 }],
    };
    renderRunning([
      card({}),
      card({ id: "job:j2", title: "November calendar", stateKey: "needs_input", sourceId: "j2", href: "/jobs/j2" }),
    ]);

    expect(rowNames()).toEqual(["November calendar", "Weekly meal plan", "Lisbon trip", "Waiting to start"]);
    expect(screen.getByText("3 running · 1 queued")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Lisbon trip" })).toHaveAttribute("aria-valuetext", "4 / 9 tasks");
    expect(screen.getByRole("progressbar", { name: "Weekly meal plan" })).toHaveAttribute("aria-valuetext", "Working");
    expect(screen.getByText("Searching the web")).toBeInTheDocument();
    expect(screen.queryByText("Worker turn")).not.toBeInTheDocument();
  });

  it("filters by kind from the chips, with counts", () => {
    state.conversations = [conversation("agent:mai:main", "Weekly meal plan")];
    renderRunning([card({}), card({ id: "cron:triage", kind: "cron", title: "Email triage", sourceId: "triage", progress: undefined })]);

    fireEvent.click(screen.getByRole("button", { name: /^Jobs/ }));
    expect(screen.getByRole("button", { name: /^Jobs/ })).toHaveAttribute("aria-pressed", "true");
    expect(rowNames()).toEqual(["Lisbon trip"]);

    fireEvent.click(screen.getByRole("button", { name: /^Flows/ }));
    expect(screen.getByText("Nothing of this kind is running.")).toBeInTheDocument();
  });

  it("follows the project scope for agent conversations", () => {
    state.conversations = [conversation("agent:mai:main", "In scope", "p1"), conversation("agent:mai:other", "Elsewhere", "p2")];
    renderRunning([], "p1");
    expect(rowNames()).toEqual(["In scope"]);
  });

  it("stops an agent's run and asks before stopping a job", async () => {
    state.conversations = [conversation("agent:mai:main", "Weekly meal plan")];
    renderRunning([card({})]);

    fireEvent.click(screen.getByRole("button", { name: "Stop Weekly meal plan" }));
    expect(state.stopConversation).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: "agent:mai:main" }));

    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop Lisbon trip" }));
    expect(confirm).toHaveBeenCalled();
    expect(state.cancelJob).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it("offers no stop on rows it cannot stop from here", () => {
    renderRunning([card({ id: "flow:r1", kind: "flow", title: "Invoice intake", sourceId: "invoice", progress: { done: 2, unit: "steps" } })]);
    expect(screen.queryByRole("button", { name: /^Stop/ })).not.toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Invoice intake" })).toHaveAttribute("aria-valuetext", "2 steps done");
  });

  it("marks an agent that runs elsewhere", () => {
    state.conversations = [conversation("agent:peer:main", "Shared planning")];
    renderRunning([]);
    expect(document.querySelectorAll("[data-remote-agent-badge]")).toHaveLength(1);
  });

  it("says plainly when nothing is running", () => {
    renderRunning([]);
    expect(screen.getByText("Nothing is running. Work you start, and anything on a schedule, shows here.")).toBeInTheDocument();
  });
});
