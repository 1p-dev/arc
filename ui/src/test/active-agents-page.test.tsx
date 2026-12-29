/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  conversations: [] as Array<Record<string, unknown>>,
  queue: null as Record<string, unknown> | null,
  resources: null as Record<string, unknown> | null,
  projectsEnabled: true,
  scopeReady: true,
  allProjects: false,
  projectId: "project-one",
  conversationHookCalls: 0,
  stopConversation: vi.fn(),
  refresh: vi.fn(async () => undefined),
  setQueuePaused: vi.fn(async () => undefined),
}));

vi.mock("@/hooks/useActiveAgentConversations", () => ({
  useActiveAgentConversations: () => {
    state.conversationHookCalls += 1;
    return {
      conversations: state.conversations,
      queue: state.queue,
      resources: state.resources,
      loading: false,
      error: null,
      stoppingSessionKey: null,
      pausingQueue: false,
      refresh: state.refresh,
      stopConversation: state.stopConversation,
      setQueuePaused: state.setQueuePaused,
    };
  },
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => {
    const projects = [
      {
        id: "project-one",
        name: "Client Launch",
        description: null,
        avatar: { kind: "initials" },
        counts: {},
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
      {
        id: "project-two",
        name: "Internal",
        description: null,
        avatar: { kind: "initials" },
        counts: {},
        createdAt: "2026-07-01T00:00:00.000Z",
        updatedAt: "2026-07-01T00:00:00.000Z",
      },
    ];
    const selectedProject = projects.find((project) => project.id === state.projectId) ?? null;
    return {
      enabled: state.projectsEnabled,
      ready: state.scopeReady,
      allProjects: state.allProjects,
      scopeProjectId: state.scopeReady && state.projectsEnabled && !state.allProjects
        ? state.projectId
        : undefined,
      selectedProject,
      projects,
      loading: false,
    };
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    {
      id: "writer",
      name: "Writer",
      identity: { avatarUrl: "/writer.png" },
      profile: { description: "Launch copy and content" },
    },
    {
      id: "researcher",
      name: "Researcher",
      identity: { avatarUrl: "/researcher.png" },
    },
  ],
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({
    openWithPrompt: vi.fn(),
    activeDefinition: { prompts: [] },
  }),
  useAssistDefinition: vi.fn(),
}));

import ActiveAgents from "@/pages/ActiveAgents";

function conversation(overrides: Record<string, unknown> = {}) {
  const sessionKey = String(overrides.sessionKey ?? "agent:writer:aa:launch");
  const runId = String(overrides.runId ?? "run-one");
  return {
    sessionKey,
    sessionId: "session-one",
    agentId: "writer",
    projectId: "project-one",
    startedAt: Date.now() - 90_000,
    runs: [{
      sessionKey,
      sessionId: "session-one",
      runId,
      agentId: "writer",
      projectId: "project-one",
      startedAt: Date.now() - 90_000,
      origin: "chat",
    }],
    session: {
      sessionKey,
      sessionId: "session-one",
      agentId: "writer",
      title: "Launch plan",
      createdAt: "2026-07-14T10:00:00.000Z",
      updatedAt: "2026-07-14T10:05:00.000Z",
      lastText: "Durable reply",
    },
    latestLine: { role: "assistant", text: "Durable reply" },
    liveText: "Live answer being typed",
    liveUpdatedAt: Date.now(),
    ...overrides,
  };
}

function PageTree({ path }: { path: string }) {
  function LocationProbe() {
    const location = useLocation();
    return <output data-testid="location">{location.pathname}{location.search}</output>;
  }

  return (
    <MemoryRouter initialEntries={[path]}>
      <LocationProbe />
      <Routes>
        <Route path="/manage/active-agents/by-project" element={<ActiveAgents />} />
        <Route path="/manage/active-agents/by-project/:projectId" element={<ActiveAgents />} />
      </Routes>
    </MemoryRouter>
  );
}

function renderPage(path = "/manage/active-agents/by-project") {
  const result = render(<PageTree path={path} />);
  return {
    ...result,
    rerenderPage: () => result.rerender(<PageTree path={path} />),
  };
}

beforeEach(() => {
  state.projectsEnabled = true;
  state.scopeReady = true;
  state.allProjects = false;
  state.projectId = "project-one";
  state.conversationHookCalls = 0;
  state.queue = null;
  state.resources = null;
  state.stopConversation.mockReset();
  state.refresh.mockClear();
  state.setQueuePaused.mockClear();
  state.conversations = [
    conversation(),
    conversation({
      sessionKey: "agent:researcher:aa:internal",
      sessionId: "session-two",
      runId: "run-two",
      agentId: "researcher",
      projectId: "project-two",
      session: {
        sessionKey: "agent:researcher:aa:internal",
        sessionId: "session-two",
        agentId: "researcher",
        title: "Market research",
        createdAt: "2026-07-14T09:00:00.000Z",
        updatedAt: "2026-07-14T09:10:00.000Z",
        lastText: "Collecting sources",
      },
      latestLine: { role: "user", text: "Collect the latest sources" },
      liveText: null,
      liveUpdatedAt: null,
    }),
  ];
});

describe("ActiveAgents", () => {
  it("renders a clean conversation card with a full avatar, moving line and chat controls", () => {
    renderPage();

    expect(screen.getByRole("heading", { name: "Client Launch" })).toBeInTheDocument();
    expect(screen.queryByText("Internal")).not.toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Writer" })).toHaveClass("h-16", "w-16");
    expect(screen.getByText("Live answer being typed")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Launch plan" })).toHaveAttribute(
      "href",
      "/chat/agent/writer/aa/launch",
    );
    expect(screen.getAllByText("Chat created")).toHaveLength(1);
    expect(screen.getAllByText("Last updated")).toHaveLength(1);

    fireEvent.click(screen.getAllByRole("button", { name: "Stop agent" })[0]);
    expect(state.stopConversation).toHaveBeenCalledWith(state.conversations[0]);
  });

  it("draws the running dots as circles, not in the site's squircle corners", () => {
    renderPage();

    const dots = screen.getByRole("link", { name: "Open Launch plan" }).querySelectorAll(".animate-pulse");
    // On the avatar, in the Running badge and beside the live text.
    expect(dots).toHaveLength(3);
    for (const dot of dots) expect(dot).toHaveClass("rounded-full", "[corner-shape:round]");
  });

  it("keeps refresh in the header and leaves project scope to the global selector", () => {
    renderPage();

    const refresh = screen.getByRole("button", { name: "Refresh" });
    const pageHeading = screen.getByRole("heading", { name: "Active Agents" });
    const agentFilter = screen.getByRole("combobox", { name: "Filter by agent" });

    // The controls sit in the page header's right column, so the title comes
    // first in document order and both controls share the header block with it.
    expect(pageHeading.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(refresh.compareDocumentPosition(agentFilter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Scope belongs to the header project and the All projects switch. A
    // third control here only gave the three a way to disagree.
    expect(screen.queryByRole("combobox", { name: "Filter by project" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("honours the exact project scope seeded by the provider and preserves filters", () => {
    state.projectId = "project-two";
    renderPage("/manage/active-agents/by-project/project-two?agent=researcher&sort=oldest");

    expect(screen.getByText("Market research")).toBeInTheDocument();
    expect(screen.queryByText("Launch plan")).not.toBeInTheDocument();
    expect(screen.getByText(/Live conversations in Internal\./)).toBeInTheDocument();

    expect(screen.getByTestId("location")).toHaveTextContent(
      "/manage/active-agents/by-project/project-two?agent=researcher&sort=oldest",
    );
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
  });

  it("crosses all-projects with the agent and sort filters", () => {
    state.allProjects = true;
    const view = renderPage("/manage/active-agents/by-project?agent=researcher&sort=oldest");

    expect(screen.getByText("Market research")).toBeInTheDocument();
    expect(screen.queryByText("Launch plan")).not.toBeInTheDocument();

    state.allProjects = false;
    view.rerenderPage();
    expect(screen.getByTestId("location")).toHaveTextContent(
      "/manage/active-agents/by-project?agent=researcher&sort=oldest",
    );
    expect(screen.queryByText("Market research")).not.toBeInTheDocument();
  });

  it("uses a Global group only for unresolved project ids", () => {
    state.conversations = [conversation({ projectId: "legacy-project" })];
    state.allProjects = true;
    renderPage();

    expect(screen.getByRole("heading", { name: "Global" })).toBeInTheDocument();
  });

  it("stays global without Projects support and keeps the title before filters", () => {
    state.projectsEnabled = false;
    state.allProjects = true;
    renderPage("/manage/active-agents/by-project/project-two");

    const pageHeading = screen.getByRole("heading", { name: "Active Agents" });
    const agentFilter = screen.getByRole("combobox", { name: "Filter by agent" });
    expect(pageHeading.compareDocumentPosition(agentFilter) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("switch", { name: "All projects" })).not.toBeInTheDocument();
    expect(screen.getByText("Launch plan")).toBeInTheDocument();
    expect(screen.getByText("Market research")).toBeInTheDocument();
    expect(screen.getByText(/Live conversations on this installation\. 2 active conversations\./)).toBeInTheDocument();
  });

  it("does not mount the active-conversation request while project scope is unresolved", () => {
    state.scopeReady = false;

    renderPage();

    expect(screen.getByText("Loading project scope...", { selector: "[role='status']" })).toBeInTheDocument();
    expect(state.conversationHookCalls).toBe(0);
    expect(screen.queryByText("Launch plan")).not.toBeInTheDocument();
  });

  it("hides the queue panel when there is no budget and nothing queued", () => {
    state.queue = {
      budget: null,
      reservedInteractive: 0,
      executing: { total: 2, interactive: 1, background: 1 },
      backgroundHeld: false,
      holds: [],
      waiting: [],
    };
    renderPage("/manage/active-agents/by-project?scope=all");
    expect(screen.queryByTestId("turn-queue-panel")).not.toBeInTheDocument();
  });

  it("shows budget usage, queued runs with positions, and the pause control", () => {
    state.queue = {
      budget: 8,
      reservedInteractive: 2,
      executing: { total: 8, interactive: 2, background: 6 },
      backgroundHeld: false,
      holds: [],
      waiting: [
        {
          class: "background",
          sessionKey: "agent:researcher:subagent:abc",
          lane: "subagent",
          runId: "queued-run",
          enqueuedAtMs: Date.now() - 30_000,
          position: 1,
        },
      ],
    };
    renderPage("/manage/active-agents/by-project?scope=all");
    expect(screen.getByText(/8 of 8 turn slots in use/)).toBeInTheDocument();
    expect(screen.getByText(/1 run queued/)).toBeInTheDocument();
    expect(screen.getByText("#1")).toBeInTheDocument();
    expect(screen.getAllByText("Researcher").length).toBeGreaterThan(0);
    expect(screen.getByText("Subagent")).toBeInTheDocument();
    const pauseButton = screen.getByRole("button", { name: /Pause background work/ });
    fireEvent.click(pauseButton);
    expect(state.setQueuePaused).toHaveBeenCalledWith(true);
  });

  it("shows the hold reason and a resume control while paused", () => {
    state.queue = {
      budget: 8,
      reservedInteractive: 2,
      executing: { total: 1, interactive: 1, background: 0 },
      backgroundHeld: true,
      holds: [
        { key: "disk-critical", reason: "disk critical: free space is nearly exhausted", sinceMs: Date.now() - 60_000 },
        { key: "operator", reason: "paused by the operator", sinceMs: Date.now() - 10_000 },
      ],
      waiting: [],
    };
    renderPage("/manage/active-agents/by-project?scope=all");
    expect(screen.getByText(/Background work is paused — disk critical/)).toBeInTheDocument();
    expect(screen.getByText(/Chat turns still run/)).toBeInTheDocument();
    const resumeButton = screen.getByRole("button", { name: /Resume background work/ });
    fireEvent.click(resumeButton);
    expect(state.setQueuePaused).toHaveBeenCalledWith(false);
  });

  it("shows CPU, memory, disk and slot stats beside the queue", () => {
    state.queue = {
      budget: 8,
      reservedInteractive: 2,
      executing: { total: 5, interactive: 2, background: 3 },
      backgroundHeld: false,
      holds: [],
      waiting: [],
    };
    state.resources = {
      state: "ok",
      cpu: { percent: 94, throttledPercent: 72, cpuLimit: 1, state: "high" },
      memory: { usedBytes: 2 * 1024 ** 3, limitBytes: 8 * 1024 ** 3, fraction: 0.25 },
      disk: { state: "elevated", fraction: 0.78 },
    };
    renderPage("/manage/active-agents/by-project?scope=all");

    expect(screen.getByText("5/8")).toBeInTheDocument();
    expect(screen.getByText("94%")).toBeInTheDocument();
    expect(screen.getByText("throttled 72%")).toBeInTheDocument();
    expect(screen.getByText("25%")).toBeInTheDocument();
    expect(screen.getByText("2.0 of 8.0 GiB")).toBeInTheDocument();
    expect(screen.getByText("78%")).toBeInTheDocument();
  });

  it("shows the panel for live stats even with no budget and an empty queue", () => {
    state.queue = {
      budget: null,
      reservedInteractive: 0,
      executing: { total: 3, interactive: 3, background: 0 },
      backgroundHeld: false,
      holds: [],
      waiting: [],
    };
    state.resources = {
      state: "ok",
      cpu: { percent: 12, throttledPercent: 0, cpuLimit: null, state: "ok" },
      memory: { usedBytes: 1024 ** 3, limitBytes: null, fraction: null },
      disk: null,
    };
    renderPage("/manage/active-agents/by-project?scope=all");

    expect(screen.getByTestId("turn-queue-panel")).toBeInTheDocument();
    expect(screen.getByText("3 running")).toBeInTheDocument();
    expect(screen.getByText("no cpu limit")).toBeInTheDocument();
    expect(screen.getByText("no memory limit")).toBeInTheDocument();
  });
});

describe("ActiveAgents card line", () => {
  // Rows as mai's `sessions.preview` returned them under the operator's report of 2026-10-13.
  const TASK_EVENT_ROW =
    '[[oc:task-event]] {"type":"completed","taskId":"66f4cf89-fbed-4887-a816-a96686c174c8","jobId":"12babea1-4fd1-4cda-92ab-9949c93c40a8","taskTitle":"Write half-page recommendation memo"}\n\nTask "Write half-page recommendation memo" completed. Read job_status...';
  const WORKER_INIT_ROW =
    '[Team Chat Message]: [[oc:worker-task-init]] {"taskId":"b003c8a4-b677-44c0-baf2-c7cb9c4c62b3","jobId":"e7313275-e422-4237-a6ad-01c60861acaf"}\n\nIMPORTANT FIRST STEPS, in order...';

  function card(overrides: Record<string, unknown>) {
    state.conversations = [conversation({ liveText: null, liveUpdatedAt: null, ...overrides })];
    renderPage();
    return screen.getByRole("link", { name: "Open Launch plan" });
  }

  it("labels a job's event by the job, never as the operator", () => {
    const link = card({
      latestLine: { role: "user", text: "Task completed: Write half-page recommendation memo", source: "job" },
    });

    expect(link).toHaveTextContent("Task completed: Write half-page recommendation memo");
    expect(link).toHaveTextContent(/^.*Job.*Task completed/);
    expect(link).not.toHaveTextContent("You");
  });

  it("reads a raw control line from the chat index as its summary, with its real source", () => {
    const link = card({
      latestLine: null,
      session: { ...conversation().session, lastText: TASK_EVENT_ROW },
    });

    expect(link).toHaveTextContent("Task completed: Write half-page recommendation memo");
    expect(link).not.toHaveTextContent("[[oc:");
    expect(link).not.toHaveTextContent("66f4cf89");
    expect(link).not.toHaveTextContent("You");
    expect(screen.getByText("Job")).toBeInTheDocument();
  });

  it("calls a coordinator's assignment the coordinator's", () => {
    const link = card({ latestLine: null, session: { ...conversation().session, lastText: WORKER_INIT_ROW } });

    expect(link).toHaveTextContent("Task assigned");
    expect(screen.getByText("Coordinator")).toBeInTheDocument();
    expect(link).not.toHaveTextContent("Team Chat Message");
    expect(link).not.toHaveTextContent("jobId");
  });

  it("falls back to a neutral line without a speaker when nothing human is left", () => {
    const link = card({
      latestLine: null,
      session: { ...conversation().session, lastText: '[[oc:tools-loaded]] {"toolsets":["job-admin"]}' },
    });

    expect(link).toHaveTextContent("Waiting for the next update…");
    expect(link).not.toHaveTextContent("Latest message");
    expect(link).not.toHaveTextContent("tools-loaded");
  });

  it("cleans the live reply as it streams", () => {
    const link = card({
      liveText: "<think>Check the totals first.</think>[[e:say]]The totals match.[[/e:say]]",
      liveUpdatedAt: Date.now(),
    });

    expect(link).toHaveTextContent("The totals match.");
    expect(link).not.toHaveTextContent("Check the totals first");
    expect(link).not.toHaveTextContent("[[e:say]]");
    expect(link).toHaveTextContent("Writer · live");
  });

  it("shows the last line in plain words, live and at rest, as the Dashboard does", () => {
    card({
      liveText: "Checked so far:\n\n**Two invoices** are open: [Harbour Bakery](https://example.com/2041) and `INV-2043`.",
      liveUpdatedAt: Date.now(),
    });
    expect(screen.getByText("Two invoices are open: Harbour Bakery and INV-2043.")).toBeInTheDocument();
    cleanup();

    card({ latestLine: { role: "assistant", text: "## Order\n\n1. **Flour**, 40 bags\n\n---", source: "author" } });
    expect(screen.getByText("Flour, 40 bags")).toBeInTheDocument();
    cleanup();

    // A line of signs alone has no words, so nobody is named as saying it.
    card({ latestLine: { role: "user", text: "---", source: "author" } });
    expect(screen.getByText("Waiting for the next update…")).toBeInTheDocument();
    expect(screen.queryByText("You")).not.toBeInTheDocument();
  });

  it("keeps an operator's own words labelled You", () => {
    card({ latestLine: { role: "user", text: "Collect the latest sources", source: "author" } });

    expect(screen.getByText("You")).toBeInTheDocument();
    expect(screen.getByText("Collect the latest sources")).toBeInTheDocument();
  });

  it("paints the preview in opaque tones (ClearType, ruling 4)", () => {
    card({ latestLine: { role: "assistant", text: "Durable reply", source: "author" } });

    const line = screen.getByText("Durable reply");
    expect(line).toHaveClass("text-foreground");
    expect(line.className).not.toMatch(/text-foreground\/\d+/);
    const box = line.parentElement;
    expect(box?.className ?? "").not.toMatch(/\bbg-[a-z-]+\/\d+/);
    // A rounded fill directly under text loses ClearType even when opaque, so
    // the words' own fill is square, and it is no box: a line stands beside it.
    expect(box).toHaveClass("bg-card", "md:border-l");
    expect(box?.className ?? "").not.toMatch(/\brounded/);
  });
});
