/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ResourceSnapshot, SystemResourcesState } from "@/monitors/system-resources";

const state = vi.hoisted(() => ({
  data: null as SystemResourcesState | null,
  gateway: {
    // Typed with the call signature so a test can vary the reply per method.
    request: vi.fn((_method: string, _params?: unknown) => new Promise(() => undefined)),
  },
  scrollIntoView: vi.fn(),
  frame: 0,
  assist: {
    open: vi.fn(),
    ensureSessionKey: vi.fn(() => "agent:main:aa:panel-1"),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
  useFeatures: () => ({
    methods: ["system.resources.status", "system.resources.history", "system.resources.events"],
    events: ["system.resources.pressure"],
  }),
}));

vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => ({ data: state.data }),
  useAgentList: () => [{ id: "main", isDefault: true }],
}));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => state.assist,
}));

vi.mock("recharts", () => {
  const Parent = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const Leaf = () => null;
  return {
    Area: Leaf,
    AreaChart: Parent,
    CartesianGrid: Leaf,
    ReferenceArea: Leaf,
    ReferenceLine: Leaf,
    ResponsiveContainer: Parent,
    Tooltip: Leaf,
    XAxis: Leaf,
    YAxis: Leaf,
  };
});

import SystemResources from "@/pages/SystemResources";

function snapshot(): ResourceSnapshot {
  return {
    v: 1,
    atMs: Date.now(),
    state: "ok",
    sampleIntervalMs: 10_000,
    cgroupMode: "v2",
    memory: {
      currentBytes: 1_100_000_000,
      workingSetBytes: 1_000_000_000,
      limitBytes: 2_000_000_000,
      fraction: 0.5,
      anonBytes: 900_000_000,
      fileBytes: 100_000_000,
    },
    cpu: { percent: 18, throttledPercent: 0, cpuLimit: 2 },
    activity: { activeTasks: 1, queuedTasks: 0 },
    topProcesses: [
      {
        pid: 101,
        ppid: 1,
        name: "1p-gateway",
        rssBytes: 500_000_000,
        owner: {
          runId: "run-101",
          sessionKey: "agent:main:aa:test",
          command: "collect research",
        },
      },
    ],
    gateway: {
      rssBytes: 500_000_000,
      heapTotalBytes: 240_000_000,
      heapUsedBytes: 160_000_000,
      externalBytes: 20_000_000,
      arrayBuffersBytes: 10_000_000,
      heapLimitBytes: 1_000_000_000,
      uptimeSeconds: 3_600,
    },
    recentPressurePeak: { atMs: Date.now() - 120_000, state: "high", fraction: 0.86 },
    projectedMsToLimit: null,
    disk: {
      state: "ok",
      atMs: Date.now(),
      fraction: 0.4,
      mounts: [
        {
          path: "/data/state",
          label: "state",
          totalBytes: 10_000_000_000,
          freeBytes: 6_000_000_000,
          fraction: 0.4,
        },
      ],
      attribution: [
        {
          label: "workspace",
          path: "/data/state/workspace",
          bytes: 1_000_000_000,
          truncated: true,
        },
        {
          label: "tools",
          path: "/data/state/tools",
          bytes: 500_000_000,
          truncated: false,
          children: [
            { name: "dotnet", bytes: 300_000_000, truncated: false },
            { name: "npm-cache", bytes: 200_000_000, truncated: false },
          ],
        },
        // Root-owned homes of the retired per-agent users: present, real, and unreadable by the runtime.
        {
          label: "runtime-principals",
          path: "/data/state/runtime-principals",
          bytes: 0,
          truncated: true,
          unreadable: true,
        },
        // A merely truncated zero is an unlucky scan, not a finding: no row.
        { label: "cron", path: "/data/state/cron", bytes: 0, truncated: true },
      ],
    },
  };
}

function resourcesState(): SystemResourcesState {
  return {
    available: true,
    stale: false,
    snapshot: snapshot(),
    agentsRunning: 1,
    diskSafeguard: null,
    diskTestOverride: null,
    safeMode: null,
    browser: {
      sessions: [
        {
          profile: "research",
          transportPid: 202,
          ageMs: 600_000,
          idleMs: 90_000,
          ready: true,
          activeCalls: 1,
          owned: true,
        },
        {
          profile: "external",
          transportPid: 303,
          ageMs: 300_000,
          idleMs: 30_000,
          ready: true,
          activeCalls: 0,
          owned: false,
        },
      ],
      recentReleases: [
        {
          atMs: Date.now() - 120_000,
          profile: "shopping",
          tier: 1,
          note: "browser session released; pages closed, logins kept",
        },
      ],
      processes: {
        available: true,
        count: 6,
        privateBytes: 512 * 1024 ** 2,
        measuredCount: 6,
      },
    },
    governor: {
      enabled: true,
      mode: "enforce",
      posture: "normal",
      pressureState: "ok",
      stale: false,
      sinceMs: null,
      restrictions: [],
      decisions: {},
    },
    execReservations: {
      reservationCount: 1,
      activeReservedBytes: 256 * 1024 ** 2,
      reservations: [],
      reconciliation: { checkedAtMs: Date.now(), released: [] },
    },
    recent: [],
    lastReceivedAtMs: Date.now(),
  };
}

function renderPage(path = "/admin/resources#browser-processes") {
  return render(
    // App.tsx wraps every route in the tooltip provider; the storage bar's
    // hover detail needs it here too.
    <TooltipProvider>
      <MemoryRouter initialEntries={[path]}>
        <SystemResources />
      </MemoryRouter>
    </TooltipProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.data = resourcesState();
  state.frame = 0;
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: state.scrollIntoView,
  });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(performance.now());
    state.frame += 1;
    return state.frame;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  // PageHeader draws the phone's Admin back link (AdminParentLink), whose useIsMobile listens to the media query.
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
});

describe("SystemResources page", () => {
  it("asks the agent to clean up rather than deleting from the page", async () => {
    // The page must never grow its own delete control: what is safe to remove
    // is a judgement with the operator's files on the other side of it, so it
    // belongs in a chat they can read and interrupt.
    state.gateway.request.mockImplementation((method: string) =>
      method === "sessions.create"
        ? Promise.resolve({ ok: true, payload: {} })
        : method === "system.resources.cleanup.request"
        ? Promise.resolve({
            ok: true,
            payload: {
              delivered: true,
              agentId: "main",
              sessionKey: "agent:main:main",
              deliveryId: "d1",
              status: "queued",
            },
          })
        : new Promise(() => undefined),
    );
    renderPage();

    fireEvent.click(screen.getByRole("button", { name: "Clean up storage" }));

    // Into the assist panel the operator is looking at, not the main chat:
    // an unsupervised deletion is the thing this whole flow exists to avoid.
    expect(state.assist.open).toHaveBeenCalled();
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("sessions.create", {
        key: "agent:main:aa:panel-1",
        agentId: "main",
      }),
    );
    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("system.resources.cleanup.request", {
        sessionKey: "agent:main:aa:panel-1",
        agentId: "main",
      }),
    );
    await waitFor(() => expect(screen.getByText(/Asked your assistant/)).toBeInTheDocument());
  });

  it("reveals which items fill a category, on demand", async () => {
    // "Installed tools: 500 MB" is not actionable; "dotnet: 300 MB" is. The
    // detail is opt-in so the legend stays scannable.
    renderPage();

    expect(screen.queryByText("dotnet")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Installed tools/ }));
    await waitFor(() => expect(screen.getByText("dotnet")).toBeInTheDocument());
    expect(screen.getByText("npm-cache")).toBeInTheDocument();
    // Beside the categories, not inside its own: its longer names would push the next ones aside.
    expect(screen.getByRole("button", { name: /Installed tools/ }).closest("li")).not.toHaveTextContent("dotnet");
    expect(screen.getByRole("list", { name: "Installed tools" })).toHaveTextContent("dotnet");
  });

  it("names the storage residual for what it is, and marks a truncated category", () => {
    // The residual is a subtraction, not a place, so it is named for what it
    // is. The truncation marker is what stops it being read as a measurement:
    // when a category could not be fully scanned, part of the remainder
    // really belongs to that category.
    renderPage();

    const storage = screen.getByRole("img", { name: /Main disk:/ });
    // The fixture mount is a dedicated data volume, so the residual must not
    // claim to be the system.
    expect(storage).toHaveAccessibleName(/Other storage/);
    expect(storage).not.toHaveAccessibleName(/System/);
    // Legend carries the discovered category and the truncation marker.
    expect(screen.getByText("Installed tools")).toBeInTheDocument();
    const truncatedSizes = screen.getAllByText((_, element) =>
      /^[\d.]+\s[KMGT]?B\+$/.test(element?.textContent ?? ""),
    );
    expect(truncatedSizes.length).toBeGreaterThan(0);
    // A folder Player One may not read must still be named, not silently absorbed
    // into System where it reads as the machine's own files.
    expect(screen.getByText("Old agent homes")).toBeInTheDocument();
    expect(screen.getByText("not measurable")).toBeInTheDocument();
    expect(screen.queryByText("Scheduled tasks")).not.toBeInTheDocument();
  });

  it("focuses section hashes and shows ownership-safe browser, runtime, and command detail", async () => {
    renderPage();

    const browserSection = document.getElementById("browser-processes");
    expect(browserSection).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(browserSection));
    expect(state.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });

    for (const id of ["memory", "cpu", "disk", "browser-processes", "top-processes"]) {
      const section = document.getElementById(id);
      expect(section).toHaveAttribute("tabindex", "-1");
      expect(section).toHaveClass("border-t", "border-border", "pt-10");
      expect(section).toHaveClass("outline-offset-[5px]");
      expect(section).not.toHaveClass("rounded-lg", "bg-card", "border", "shadow-sm", "p-5");
    }
    expect(screen.getByRole("heading", { name: "Browser" })).toBeInTheDocument();
    expect(screen.getByText("Agent browser use")).toBeInTheDocument();
    expect(screen.getByText(/Recent high peak at 86%/)).toBeInTheDocument();
    expect(screen.getByText("research")).toBeInTheDocument();
    expect(screen.getByText("512.0 MB")).toBeInTheDocument();
    expect(screen.getByText(/1 externally managed browser session is visible/)).toBeInTheDocument();
    expect(screen.getByText(/shopping/)).toBeInTheDocument();
    expect(screen.getByText(/pages closed, sign-in kept/)).toBeInTheDocument();
    // The runtime's own footprint reads as a line of the section description
    // rather than its own heading.
    expect(screen.getByText(/Arc itself is using/)).toHaveTextContent(
      "Arc itself is using 476.8 MB resident memory.",
    );
    expect(screen.getByText("Managed command")).toBeInTheDocument();
    expect(screen.getByText(/1 active command reservation protects/)).toBeInTheDocument();
  });

  it("fades the offset fragment highlight without moving focus", () => {
    vi.useFakeTimers();
    const rendered = renderPage();
    try {
      act(() => vi.advanceTimersByTime(32));

      const browserSection = document.getElementById("browser-processes");
      // A soft brand tint, not the heavy ring: this marks where you landed.
      expect(browserSection).toHaveClass(
        "outline-[hsl(var(--brand-icon)/0.35)]",
        "outline-offset-[5px]",
        "duration-0",
      );
      expect(document.activeElement).toBe(browserSection);

      act(() => vi.advanceTimersByTime(1_200));

      expect(browserSection).toHaveClass("outline-transparent", "duration-500");
      expect(document.activeElement).toBe(browserSection);
    } finally {
      rendered.unmount();
      vi.useRealTimers();
    }
  });

  it("dims both charts while a range fetch is in flight and restores them together", async () => {
    // History and events are fetched together, so both must settle before
    // Promise.all resolves and the charts come back.
    const resolvers: Array<(value: unknown) => void> = [];
    state.gateway.request = vi.fn(
      () => new Promise((resolve) => { resolvers.push(resolve); }),
    );

    renderPage("/admin/resources");

    // The request never resolves yet: the charts hold their old series at a
    // reduced opacity rather than collapsing.
    const dimmed = document.querySelectorAll(".h-64.opacity-40");
    expect(dimmed).toHaveLength(2);
    for (const chart of dimmed) {
      expect(chart).toHaveClass("transition-opacity", "duration-150");
    }

    await act(async () => {
      for (const resolve of resolvers) {
        resolve({ ok: true, payload: { samples: [], events: [] } });
      }
    });

    expect(document.querySelectorAll(".h-64.opacity-40")).toHaveLength(0);
    expect(document.querySelectorAll(".h-64.opacity-100")).toHaveLength(2);
  });

  it("drops the release list entirely when nothing has been released", () => {
    const base = resourcesState();
    state.data = {
      ...base,
      browser: { ...base.browser!, recentReleases: [] },
    };

    renderPage("/admin/resources#browser-processes");

    // An empty release log is the normal state, so the heading must not
    // appear at all rather than introducing a "nothing here" line.
    expect(screen.queryByText("Recent automatic releases")).not.toBeInTheDocument();
    expect(screen.queryByText(/No automatic browser release/)).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Browser" })).toBeInTheDocument();
  });

  it("shows the release list once a release is recorded", () => {
    renderPage("/admin/resources#browser-processes");

    expect(screen.getByText("Recent automatic releases")).toBeInTheDocument();
    expect(screen.getByText(/pages closed, sign-in kept/)).toBeInTheDocument();
  });

  it("keeps a formal browser area with an honest fallback for older runtimes", () => {
    state.data = {
      ...resourcesState(),
      browser: null,
      governor: null,
      execReservations: null,
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getByRole("heading", { name: "Browser" })).toBeInTheDocument();
    expect(screen.getByText(/Managed-browser diagnostics are unavailable/)).toBeInTheDocument();
  });

  it("shows active direct-CDP agent use without calling it a warm session", () => {
    state.data = {
      ...resourcesState(),
      browser: {
        sessions: [],
        recentReleases: [],
        profiles: [
          {
            profile: "player-one",
            transport: "cdp",
            tabCount: 3,
            processCount: null,
            state: "running",
            connectionCount: 1,
            activeCalls: 1,
            idleMs: null,
          },
        ],
        processes: {
          available: true,
          count: null,
          privateBytes: null,
          measuredCount: 0,
        },
      },
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getByText("Managed Chrome")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(screen.getByText("Agent browser use")).toBeInTheDocument();
    expect(screen.getByText("1 active now")).toBeInTheDocument();
    const profileRow = screen.getByText("player-one").closest("tr");
    expect(profileRow).toBeTruthy();
    expect(within(profileRow!).getByText("3 tabs")).toBeInTheDocument();
    expect(within(profileRow!).getByText("Active now")).toBeInTheDocument();
    expect(within(profileRow!).getByText("Not measured")).toBeInTheDocument();
    expect(within(profileRow!).queryByText("1 warm")).not.toBeInTheDocument();
    expect(screen.getByText("running · 3 tabs · processes not measured")).toBeInTheDocument();
  });

  it("shows an idle live direct-CDP transport as attached", () => {
    state.data = {
      ...resourcesState(),
      browser: {
        sessions: [],
        recentReleases: [],
        profiles: [
          {
            profile: "player-one",
            transport: "cdp",
            tabCount: 3,
            processCount: 9,
            state: "running",
            connectionCount: 1,
            activeCalls: 0,
            idleMs: 20_000,
          },
        ],
        processes: {
          available: true,
          count: 9,
          privateBytes: 180 * 1024 ** 2,
          measuredCount: 9,
        },
      },
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getByText("1 attached")).toBeInTheDocument();
    const profileRow = screen.getByText("player-one").closest("tr");
    expect(profileRow).toBeTruthy();
    expect(within(profileRow!).getByText("Agent attached")).toBeInTheDocument();
  });

  it("does not count a viewer-only direct-CDP browser as agent use", () => {
    state.data = {
      ...resourcesState(),
      browser: {
        sessions: [],
        recentReleases: [],
        profiles: [
          {
            profile: "player-one",
            transport: "cdp",
            tabCount: 3,
            processCount: 9,
            state: "running",
            connectionCount: 0,
            activeCalls: 0,
            idleMs: null,
          },
        ],
        processes: {
          available: true,
          count: 9,
          privateBytes: 180 * 1024 ** 2,
          measuredCount: 9,
        },
      },
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getByText("No agent activity")).toBeInTheDocument();
    const profileRow = screen.getByText("player-one").closest("tr");
    expect(profileRow).toBeTruthy();
    expect(within(profileRow!).getByText("No agent attached")).toBeInTheDocument();
    expect(screen.getByText(/opening a viewer alone does not count/i)).toBeInTheDocument();
  });

  it("keeps idle Chrome-MCP sessions distinct as warm", () => {
    state.data = {
      ...resourcesState(),
      browser: {
        sessions: [
          {
            profile: "research",
            transportPid: 202,
            ageMs: 600_000,
            idleMs: 90_000,
            ready: true,
            activeCalls: 0,
            owned: true,
          },
        ],
        recentReleases: [],
        profiles: [
          {
            profile: "research",
            transport: "chrome-mcp",
            tabCount: null,
            processCount: 5,
            state: "running",
            connectionCount: 1,
            activeCalls: 0,
            idleMs: 90_000,
          },
        ],
        processes: {
          available: true,
          count: 5,
          privateBytes: 140 * 1024 ** 2,
          measuredCount: 5,
        },
      },
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getAllByText("1 warm")).toHaveLength(2);
    expect(screen.queryByText(/attached/)).not.toBeInTheDocument();
  });

  it("does not call unmatched owned browser processes a running profile", () => {
    state.data = {
      ...resourcesState(),
      browser: {
        sessions: [],
        recentReleases: [],
        profiles: [],
        processes: {
          available: true,
          count: 3,
          privateBytes: 96 * 1024 ** 2,
          measuredCount: 3,
        },
      },
    };

    renderPage("/admin/resources#browser-processes");

    expect(screen.getByText("Processes present")).toBeInTheDocument();
    expect(screen.getByText("3 processes present")).toBeInTheDocument();
    expect(screen.getByText(/could not match them to a running profile/)).toBeInTheDocument();
    expect(screen.queryByText("Running")).not.toBeInTheDocument();
  });
});
