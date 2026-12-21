/** @vitest-environment jsdom */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSlider } from "@/components/chat/AgentSlider";
import { ShowHelpersButton } from "@/components/chat/ShowHelpersButton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GatewayContext } from "@/gateway/store";
import type { SessionTeam } from "@/hooks/useSessionTeam";
import { ADA, DIVISIONS, ENTRIES, HAWK, LUMI, MAI, NOW, SESSIONS, WREN, session } from "./org-popup-fixtures";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mai" },
    { id: "arc-ui-manager", name: "Lumi" },
    { id: "arc-runtime-manager", name: "Wren" },
    { id: "coder", name: "Ada" },
    { id: "reviewer", name: "Hawk" },
  ],
}));
vi.mock("@/components/sharing/useChatShares", () => ({
  useChatShares: () => ({ members: [] }),
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => {},
}));

function makeTeam(helperCount: number, depthMax = 3): SessionTeam {
  const helpers = Array.from({ length: helperCount }, (_, i) => ({
    key: `agent:coder:subagent:h-${i}`,
    parentKey: MAI,
    rootKey: MAI,
    agentId: "coder",
    displayName: `Helper ${i + 1}`,
    depth: 1,
    childKeys: [],
    role: "child" as const,
    status: i < 2 ? "running" : "done",
    startedAt: NOW - (i + 1) * 60_000,
    endedAt: i < 2 ? undefined : NOW - (i + 5) * 60_000,
    lastActiveAt: new Date(NOW - (i + 1) * 60_000).toISOString(),
    messageCount: 4,
    count: 4,
  }));
  return {
    rootKey: MAI,
    depthMax,
    leads: [],
    current: {
      key: MAI,
      parentKey: undefined,
      rootKey: MAI,
      agentId: "main",
      displayName: "ARC 1p",
      depth: 0,
      childKeys: helpers.map((h) => h.key),
      role: "root",
      status: "done",
      startedAt: NOW - 60 * 60_000,
      lastActiveAt: new Date(NOW - 60_000).toISOString(),
      messageCount: 10,
      count: 10,
    },
    helpers: { active: helpers, moreCount: 0 },
    totalHelpers: helpers.length,
  };
}

function makeGateway(sessions = SESSIONS, entries = ENTRIES, team = makeTeam(12, 3)) {
  return {
    status: "connected" as const,
    request: vi.fn(async (method: string) => {
      if (method === "session_team.get") return { ok: true, payload: { team } };
      if (method === "arc.tree") return { ok: true, payload: { ok: true, rootKey: MAI, sessions, divisions: DIVISIONS, truncated: false } };
      if (method === "journal.query") return { ok: true, payload: { ok: true, entries, nextCursor: null } };
      return { ok: true, payload: {} };
    }),
    on: () => () => {},
  };
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("organisation icon working-now count, amber flag for paused or blocked chats, and +N replacement", () => {
  it("shows the live working-now count in a neutral colour when nothing is stuck", async () => {
    const healthySessions = [
      ...SESSIONS.filter((s) => s.key !== HAWK),
      session(HAWK, {
        parentKey: WREN,
        depth: 2,
        agentId: "reviewer",
        title: "Session compaction checks",
        role: "worker",
        divisionId: "arc-runtime",
        divisionName: "Arc Runtime",
        state: "running",
        statusLine: "Running compaction tests",
        lastActiveAt: new Date(NOW - 60_000).toISOString(),
        latestEntry: null,
      }),
    ];
    const gw = makeGateway(healthySessions, ENTRIES);
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const btn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(btn.textContent).toBe("2"));
    expect(btn.getAttribute("data-working-count")).toBe("2");
    expect(btn.getAttribute("data-stuck-count")).toBe("0");
    expect(btn.className).toContain("text-foreground");
    expect(btn.className).not.toContain("--tone-warning-fg");
    expect(btn.querySelector('[class*="--status-warn"]')).toBeNull();
  });

  it("keeps the count neutral for a chat whose wait passed long ago", async () => {
    const gw = makeGateway(SESSIONS, ENTRIES);
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const btn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(btn.getAttribute("data-working-count")).toBe("2"));
    expect(btn.getAttribute("data-stuck-count")).toBe("0");
    expect(btn.getAttribute("aria-label")).toBe("What's happening: 2 working");
    expect(btn.className).not.toContain("--tone-warning-fg");
    expect(btn.querySelector('[class*="--status-warn"]')).toBeNull();
  });

  it("shows an amber count and amber dot when a working chat is blocked", async () => {
    const blockedSessions = SESSIONS.map((s) =>
      s.key === HAWK
        ? {
            ...s,
            latestEntry: {
              id: 43,
              at: NOW - 3 * 60_000,
              kind: "status" as const,
              status: "blocked" as const,
              taskId: "compaction-checks",
              headline: "Blocked on the runner image",
              note: "The runner image is missing.",
            },
          }
        : s,
    );
    const gw = makeGateway(blockedSessions, ENTRIES);
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const btn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(btn.getAttribute("data-working-count")).toBe("2"));
    expect(btn.textContent).toBe("2");
    expect(btn.getAttribute("data-stuck-count")).toBe("1");
    expect(btn.getAttribute("aria-label")).toBe("What's happening: 2 working, 1 paused or blocked");
    expect(btn.className).toContain("--tone-warning-fg");
    expect(btn.querySelector('[class*="--status-warn"]')).not.toBeNull();
  });

  it("replaces the +N overflow button on multi-level teams in AgentSlider", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const team = makeTeam(12, 3);
    const gw = makeGateway(SESSIONS, ENTRIES, team);

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
            <AgentSlider sessionKey={MAI} />
          </GatewayContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const btn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(btn.textContent).toBe("2"));
    expect(screen.queryByRole("button", { name: /more agent/i })).toBeNull();
    expect(screen.queryByText(/^\+\d+$/)).toBeNull();
    expect(ADA).toBeTruthy();
  });

  it("anchors the open desktop pop-up to Radix available height without clipping its arrow", async () => {
    const gw = makeGateway(SESSIONS, ENTRIES);
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: true, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole("dialog", { name: "What's happening" });
    expect(dialog.className).toContain("--radix-popover-content-available-height");
    expect(dialog.className).toContain("flex-col");
    // Overflow clipping belongs on the inner body container, never on PopoverContent, so the arrow nub stays unclipped.
    expect(dialog.className).not.toContain("overflow-hidden");
    expect(dialog.querySelector("[data-popup-arrow]")).not.toBeNull();
  });

  it("uses the global squircle corners on the count and zero-count button while keeping only the status dot round", async () => {
    const optedOut = (root: HTMLElement) =>
      [root, ...root.querySelectorAll("*")].filter((el) => el.getAttribute("class")?.includes("[corner-shape:round]"));

    // Neutral count state: no [corner-shape:round] opt-out anywhere on the button.
    const neutralGw = makeGateway(SESSIONS, ENTRIES);
    const first = render(
      <MemoryRouter>
        <GatewayContext.Provider value={neutralGw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const neutralBtn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(neutralBtn.getAttribute("data-working-count")).toBe("2"));
    expect(neutralBtn.className).toContain("rounded-full");
    expect(optedOut(neutralBtn)).toEqual([]);
    first.unmount();

    // Stuck count state: button stays squircle; only the tiny amber dot opts out to stay a circle.
    const blockedSessions = SESSIONS.map((s) =>
      s.key === HAWK
        ? {
            ...s,
            latestEntry: {
              id: 43,
              at: NOW - 3 * 60_000,
              kind: "status" as const,
              status: "blocked" as const,
              taskId: "compaction-checks",
              headline: "Blocked on the runner image",
              note: "The runner image is missing.",
            },
          }
        : s,
    );
    const stuckGw = makeGateway(blockedSessions, ENTRIES);
    const second = render(
      <MemoryRouter>
        <GatewayContext.Provider value={stuckGw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const stuckBtn = await screen.findByTestId("show-helpers-button");
    await waitFor(() => expect(stuckBtn.getAttribute("data-stuck-count")).toBe("1"));
    expect(stuckBtn.className).not.toContain("[corner-shape:round]");
    const stuckOptedOut = optedOut(stuckBtn);
    expect(stuckOptedOut).toHaveLength(1);
    expect(stuckOptedOut[0]?.className).toContain("--status-warn");
    second.unmount();

    // Zero-count icon state: button and its avatar-stack face inherit squircle corners.
    const emptyGw = makeGateway([], []);
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={emptyGw as unknown as React.ContextType<typeof GatewayContext>}>
          <TooltipProvider>
            <ShowHelpersButton
              team={makeTeam(12, 3)}
              popup={{ open: false, onOpenChange: () => {}, sessionKey: LUMI }}
            />
          </TooltipProvider>
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const emptyBtn = await screen.findByTestId("show-helpers-button");
    expect(emptyBtn.getAttribute("data-working-count")).toBeNull();
    expect(optedOut(emptyBtn)).toEqual([]);
  });
});
