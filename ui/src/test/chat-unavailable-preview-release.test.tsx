/** @vitest-environment jsdom */
// When a reloaded chat route expects tabs (Layout's previewExpected) but the chat
// is never drawn because the agent list fails, returns empty or the gateway closes,
// Index releases the speculative preview hold so no disabled tabs button or hidden
// sidebar stays on screen, while keeping any explicit hold (such as the side chat).

import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  agentsMonitor: {
    data: null as { defaultId: string; mainKey: string; agents: Array<{ id: string; name?: string; isDefault: boolean; sessions: { count: number } }> } | null,
    loading: true,
    error: null as string | null,
  },
  gwStatus: "connected" as "connecting" | "connected" | "disconnected" | "error",
  session: {
    activeSession: null,
    loading: false,
    chatNonce: 0,
    continueSession: vi.fn(async () => {}),
    clearSession: vi.fn(),
    resetChat: vi.fn(),
    selectedAgentId: "main",
    setSelectedAgentId: vi.fn(),
  },
  project: {
    lastProjectId: "default",
    selectedProject: null,
    enabled: false,
    allProjects: false,
    ready: true,
  },
  api: {
    getSessionIndexEntry: vi.fn(async () => null),
    findWorkspace: vi.fn(async () => null),
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => mocks.agentsMonitor,
  useSessionGroup: () => null,
}));
vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: <T,>(agents: T[]) => ({ agents, ready: true }),
}));
vi.mock("@/hooks/useAgentUsage", () => ({
  useAgentUsage: () => ({ usage: {} }),
  rankAgentsByUsage: <T,>(items: T[]) => items,
}));
vi.mock("@/hooks/useAdoptChatProject", () => ({ useAdoptChatProject: () => {} }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => mocks.session,
  parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => mocks.project }));
vi.mock("@/contexts/PresentationContext", () => ({
  usePresentation: () => ({ compact: false, surface: "web" }),
}));
vi.mock("@/gateway/jobsApi", () => ({ useJobsApi: () => mocks.api }));
vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: mocks.gwStatus, error: null }),
}));
vi.mock("@/components/chat-artifacts/ChatArtifactWorkspace", () => ({
  default: () => <div data-testid="chat-workspace" />,
}));
vi.mock("@/components/chat-home/notices/HomeNotices", () => ({ HomeNotices: () => null }));
vi.mock("@/components/HomeAnnouncementModal", () => ({ default: () => null }));

import Index from "@/pages/Index";
import { PanelsToggle } from "@/components/panels/PanelsToggle";
import {
  SIDEBAR_HIDDEN_STORAGE_KEY,
  SidebarCollapseProvider,
  useSidebarCollapse,
} from "@/contexts/SidebarCollapseContext";
import { setPanelsOpen } from "@/lib/panels-open-store";
import { setPanelsToggle } from "@/lib/panels-toggle-store";

const CHAT_PATH = "/chat/agent/main/aa/983c2a4c-d328-453e-82bc-e87845e02915";

function StateProbe({ onReady }: { onReady?: (ctx: ReturnType<typeof useSidebarCollapse>) => void }) {
  const ctx = useSidebarCollapse();
  onReady?.(ctx);
  return (
    <output data-testid="state">
      {`${ctx.overrideHidden ? "override" : "free"}|${ctx.previewActive ? "preview" : "plain"}`}
    </output>
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(SIDEBAR_HIDDEN_STORAGE_KEY, "0");
  mocks.agentsMonitor = { data: null, loading: true, error: null };
  mocks.gwStatus = "connected";
  setPanelsOpen(false);
  setPanelsToggle(null);
});

afterEach(() => {
  cleanup();
  setPanelsOpen(false);
  setPanelsToggle(null);
});

describe("releasing the expected preview hold when the chat never comes", () => {
  it("drops the disabled tabs button and sidebar hold when agents.list fails", () => {
    const view = render(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("state").textContent).toBe("override|preview");
    expect(screen.getByRole("button", { name: "Hide the tabs" })).toBeDisabled();

    mocks.agentsMonitor = { data: null, loading: false, error: "agents.list failed" };
    view.rerender(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("No agents available")).toBeInTheDocument();
    expect(screen.getByTestId("state").textContent).toBe("free|plain");
    expect(document.querySelector("[data-panels-toggle]")).toBeNull();
  });

  it("drops the hold when agents.list settles with no agents", () => {
    const view = render(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Hide the tabs" })).toBeDisabled();

    mocks.agentsMonitor = { data: { defaultId: "", mainKey: "", agents: [] }, loading: false, error: null };
    view.rerender(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByText("No agents available")).toBeInTheDocument();
    expect(screen.getByTestId("state").textContent).toBe("free|plain");
    expect(document.querySelector("[data-panels-toggle]")).toBeNull();
  });

  it("keeps the side chat's hold on the sidebar when agents.list fails", () => {
    let collapse!: ReturnType<typeof useSidebarCollapse>;
    const view = render(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe onReady={(ctx) => { collapse = ctx; }} />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    // The side chat holds overrideHidden independently.
    act(() => collapse.requestHide());

    mocks.agentsMonitor = { data: null, loading: false, error: "agents.list failed" };
    view.rerender(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe onReady={(ctx) => { collapse = ctx; }} />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("state").textContent).toBe("override|plain");
    expect(document.querySelector("[data-panels-toggle]")).toBeNull();
  });

  it("holds while connecting and releases only once the gateway fails", () => {
    mocks.agentsMonitor = { data: null, loading: false, error: null };
    mocks.gwStatus = "connecting";
    const view = render(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("state").textContent).toBe("override|preview");
    expect(screen.getByRole("button", { name: "Hide the tabs" })).toBeDisabled();

    mocks.gwStatus = "error";
    view.rerender(
      <MemoryRouter initialEntries={[CHAT_PATH]}>
        <SidebarCollapseProvider previewExpected>
          <StateProbe />
          <PanelsToggle />
          <Index />
        </SidebarCollapseProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("state").textContent).toBe("free|plain");
    expect(document.querySelector("[data-panels-toggle]")).toBeNull();
  });
});
