/** @vitest-environment jsdom */

/** The first minute after something happened reads "just now" in every list, never "0m ago" or "just now ago". */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ request: vi.fn(), flows: [] as unknown[], providers: [] as unknown[] }));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: state.request, on: () => () => {} }) }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => ({ enabled: false, ready: true, allProjects: true }) }));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectLinksState: () => ({ membership: null, ready: true }),
  isEntityInProject: () => true,
}));
vi.mock("@/hooks/useFlows", () => ({ useFlows: () => ({ flows: state.flows }) }));
vi.mock("@/hooks/useFlowProviders", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useFlowProviders")>()),
  useFlowProviders: () => ({ providers: state.providers, loading: false, error: null, refresh: vi.fn() }),
}));

import SessionActivityCard from "@/components/activity/SessionActivityCard";
import { MessagingChannels } from "@/components/connections/MessagingChannels";
import FlowTriggersSection from "@/components/cron/FlowTriggersSection";
import FlowProvidersTable from "@/pages/flows/FlowProvidersTable";

const NOW = new Date("2026-06-10T12:00:00Z").getTime();
const FIRST_MINUTE: Array<[number, string]> = [
  [0, "just now"],
  [44, "just now"],
  [45, "just now"],
  [59, "just now"],
  [60, "1m ago"],
];
const before = (seconds: number) => NOW - seconds * 1000;

// Only the clock stands still, so what the page waits for still arrives.
beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ["Date"] }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe.each(FIRST_MINUTE)("%i seconds after it happened", (seconds, words) => {
  it(`a chat in the activity list says "${words}"`, () => {
    const session = { agentId: "nova", sessionId: "s-1", title: "Seed orders", updatedAt: new Date(before(seconds)).toISOString() };
    render(
      <MemoryRouter>
        <SessionActivityCard session={session as never} agentMap={new Map()} isActive={false} />
      </MemoryRouter>,
    );
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it(`a flow's trigger says "${words}", and still counts down to its next run`, () => {
    state.flows = [
      {
        name: "Watering reminder",
        workspaceId: "w-1",
        workspaceName: "Garden",
        triggers: [
          {
            subscriptionId: "t-1",
            type: "cron",
            state: "active",
            declaration: { schedule: "0 * * * *" },
            fireCount: 1,
            lastFiredAt: before(seconds),
            nextFireAt: NOW + 12_000,
          },
        ],
      },
    ];
    render(
      <MemoryRouter>
        <FlowTriggersSection />
      </MemoryRouter>,
    );
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.getByText("in 12s")).toBeInTheDocument();
  });

  it(`a flow's provider says "${words}"`, () => {
    const at = new Date(before(seconds)).toISOString();
    state.providers = [
      { id: "p-1", workspaceId: "w-1", name: "Weather", description: null, path: "weather", kind: "poller", state: "active", manifestHash: "h", manifest: {}, createdAt: at, updatedAt: at, approvedAt: null, approvedBy: null, lastError: null, managedBy: "compiled-artifact" },
    ];
    render(
      <MemoryRouter>
        <FlowProvidersTable />
      </MemoryRouter>,
    );
    expect(screen.getByText(words)).toBeInTheDocument();
  });

  it(`a messaging channel says "${words}"`, async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["slack"],
        channelLabels: { slack: "Slack" },
        channels: { slack: { configured: true } },
        channelAccounts: { slack: [{ accountId: "default", configured: true, running: true, connected: true, lastInboundAt: before(seconds) }] },
        channelDefaultAccountId: { slack: "default" },
      },
    });
    render(<MessagingChannels />);
    expect(await screen.findByText(/last activity/)).toHaveTextContent(`last activity ${words}`);
  });
});
