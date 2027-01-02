/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SIDEBAR_PROJECT_SCOPE_STORAGE_KEY,
  writeSidebarProjectScope,
} from "@/lib/sidebar-project-scope";

const PROJECTS = [
  { id: "default", name: "Default Project", isDefault: true },
  { id: "proj-alpha", name: "Alpha", isDefault: false },
  { id: "proj-beta", name: "Beta", isDefault: false },
];

type MockRequestCall = { method: string; params: Record<string, unknown> };

const mocks = vi.hoisted(() => {
  const calls: MockRequestCall[] = [];
  const play = vi.fn(async (_tone?: string) => undefined);
  const project = {
    enabled: true,
    ready: true,
    allProjects: false,
    scopeProjectId: "default" as string | undefined,
    lastProjectId: "default" as string | undefined,
    projects: [] as Array<{ id: string; name: string; isDefault: boolean }>,
  };
  const presentation = {
    compact: false,
    sidebar: false,
    viewer: false,
    desktop: false,
    surface: null as string | null,
    env: null,
  };
  let entries: Array<Record<string, unknown> & { id: string; projectId: string }> = [];
  const gateway = {
    id: "gateway",
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
    request: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === "operator.inboxListAll" || method === "operator.inboxList") {
        if (params.view === "history" || params.recipient === "others") {
          return { ok: true, payload: { requests: [], hasMore: false, nextCursor: null, counts: { total: 0, unread: 0 } } };
        }
        const rows =
          method === "operator.inboxListAll"
            ? entries
            : entries.filter((entry) => entry.projectId === params.projectId);
        return {
          ok: true,
          payload: {
            requests: rows,
            hasMore: false,
            nextCursor: null,
            counts: { total: rows.length, unread: rows.length },
          },
        };
      }
      if (method === "chat.queue.held") return { ok: true, payload: { items: [] } };
      if (method === "session_team.get") return { ok: true, payload: { team: { leads: [] } } };
      return { ok: true, payload: {} };
    }),
  };
  return {
    calls,
    play,
    project,
    presentation,
    gateway,
    setEntries: (next: Array<Record<string, unknown> & { id: string; projectId: string }>) => {
      entries = next;
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({ data: { agents: [{ id: "main", name: "Ada" }] }, loading: false, error: null }),
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: vi.fn() }),
  useOperatorInbox: () => ({ messages: [], markRead: vi.fn(async () => true) }),
}));

vi.mock("@/gateway/notificationsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/notificationsApi")>()),
  useActiveContactMode: () => ({ active: null, modes: [], refresh: vi.fn(async () => undefined) }),
}));

vi.mock("@/components/sharing/useChatShares", () => ({
  useShareJoinRequests: () => ({ loaded: true, requests: [] }),
  useRefreshShares: () => vi.fn(),
}));

vi.mock("@/hooks/useOperatorActionRunner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useOperatorActionRunner")>()),
  useOperatorActionRunner: () => ({ runAction: vi.fn(), openingRequestId: null }),
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => vi.fn(),
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.project,
}));

vi.mock("@/contexts/PresentationContext", () => ({
  usePresentation: () => mocks.presentation,
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId, allProjects }: { entryId: string; allProjects: boolean }) => (
    <div data-testid="inbox-entry-view" data-entry-id={entryId} data-all-projects={String(allProjects)} />
  ),
}));

vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: mocks.play,
}));

import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { InboxPanelHost } from "@/components/inbox-unified/InboxSurfaces";
import { useChatsNeedingYou } from "@/hooks/useChatsNeedingYou";
import { resetInboxPanelForTests } from "@/lib/inbox/inbox-open";

function makeQuestion(id: string, projectId: string, projectName: string, sessionKey: string) {
  return {
    id,
    token: `token-${id}`,
    projectId,
    projectName,
    question: `Question ${id}?`,
    source: { kind: "agent", agentId: "main", sessionKey },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    unread: true,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  };
}

function WaitingChatsProbe() {
  const keys = [...useChatsNeedingYou()].sort();
  return <output data-testid="waiting-chats">{keys.join(",")}</output>;
}

function TestApp({ client, path = "/" }: { client: QueryClient; path?: string }) {
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="*"
            element={
              <InboxSourcesProvider>
                <OperatorInbox />
                <InboxPanelHost />
                <WaitingChatsProbe />
              </InboxSourcesProvider>
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

const tray = () => document.querySelector<HTMLElement>("[data-inbox-tray]")!;
const row = (id: string) => document.querySelector<HTMLElement>(`[data-inbox-row="entry:${id}"]`);

beforeEach(() => {
  localStorage.clear();
  resetInboxPanelForTests();
  mocks.calls.length = 0;
  mocks.play.mockClear();
  mocks.gateway.request.mockClear();
  mocks.project.enabled = true;
  mocks.project.ready = true;
  mocks.project.allProjects = false;
  mocks.project.scopeProjectId = "default";
  mocks.project.lastProjectId = "default";
  mocks.project.projects = PROJECTS;
  mocks.presentation.sidebar = false;
  mocks.setEntries([
    makeQuestion("q-default", "default", "Default Project", "agent:main:aa:default-1"),
    makeQuestion("q-beta-1", "proj-beta", "Beta", "agent:main:aa:beta-1"),
    makeQuestion("q-beta-2", "proj-beta", "Beta", "agent:main:aa:beta-2"),
  ]);
});

afterEach(cleanup);

describe("Inbox follows the project picker", () => {
  it("lists and counts every project on first load of `/` when the picker says All projects", async () => {
    const client = new QueryClient();
    render(<TestApp client={client} path="/" />);

    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    expect(mocks.calls.some((call) => call.method === "operator.inboxListAll")).toBe(true);
    expect(mocks.calls.some((call) => call.method === "operator.inboxList")).toBe(false);
    expect(mocks.calls.find((call) => call.method === "chat.queue.held")?.params).toEqual({});

    fireEvent.click(tray());
    expect(row("q-default")).not.toBeNull();
    expect(row("q-beta-1")).not.toBeNull();
    expect(row("q-beta-2")).not.toBeNull();
    await waitFor(() =>
      expect(screen.getByTestId("waiting-chats").textContent).toBe(
        "agent:main:aa:beta-1,agent:main:aa:beta-2,agent:main:aa:default-1",
      ),
    );
  });

  it("keeps All projects in the Inbox after changing 'New chat in <project>' on `/`", async () => {
    const client = new QueryClient();
    const { rerender } = render(<TestApp client={client} path="/" />);

    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    mocks.calls.length = 0;

    // Changing "New chat in <project>" updates ProjectContext without narrowing aa:sidebarProjectScope.
    mocks.project.scopeProjectId = "proj-alpha";
    mocks.project.lastProjectId = "proj-alpha";
    rerender(<TestApp client={client} path="/" />);
    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    expect(mocks.calls.some((call) => call.method === "operator.inboxList")).toBe(false);

    mocks.project.scopeProjectId = "proj-beta";
    mocks.project.lastProjectId = "proj-beta";
    rerender(<TestApp client={client} path="/" />);
    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    expect(mocks.calls.some((call) => call.method === "operator.inboxList")).toBe(false);
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("narrows to only the chosen project's entries when one project is picked", async () => {
    // Starts on `/` with New chat in Beta while the picker still shows All projects (3 entries).
    mocks.project.scopeProjectId = "proj-beta";
    mocks.project.lastProjectId = "proj-beta";
    const client = new QueryClient();
    render(<TestApp client={client} path="/" />);

    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    mocks.calls.length = 0;

    act(() => {
      writeSidebarProjectScope("project");
    });

    await waitFor(() => expect(within(tray()).getByText("2")).toBeInTheDocument());
    expect(
      mocks.calls.some((call) => call.method === "operator.inboxList" && call.params.projectId === "proj-beta"),
    ).toBe(true);
    expect(mocks.calls.find((call) => call.method === "chat.queue.held")?.params).toEqual({ projectId: "proj-beta" });

    fireEvent.click(tray());
    expect(row("q-beta-1")).not.toBeNull();
    expect(row("q-beta-2")).not.toBeNull();
    expect(row("q-default")).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it("shows a second project's entries and opens them with allProjects when All projects is picked", async () => {
    writeSidebarProjectScope("project");
    const client = new QueryClient();
    render(<TestApp client={client} path="/" />);

    await waitFor(() => expect(within(tray()).getByText("1")).toBeInTheDocument());
    mocks.calls.length = 0;

    act(() => {
      writeSidebarProjectScope("all");
    });

    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    expect(mocks.calls.some((call) => call.method === "operator.inboxListAll")).toBe(true);
    expect(mocks.calls.find((call) => call.method === "chat.queue.held")?.params).toEqual({});
    expect(mocks.play).not.toHaveBeenCalled();
    expect(document.querySelector(".alert-bell-icon-flash")).toBeNull();

    fireEvent.click(tray());
    const secondProjectRow = row("q-beta-1");
    expect(secondProjectRow).not.toBeNull();
    fireEvent.click(secondProjectRow!.querySelector("button")!);

    await waitFor(() => expect(screen.getByTestId("inbox-entry-view")).toHaveAttribute("data-entry-id", "q-beta-1"));
    expect(screen.getByTestId("inbox-entry-view")).toHaveAttribute("data-all-projects", "true");
  });

  it("follows picker changes from another tab, keeps lastProject when projects are off, and respects Sidekick's own scope", async () => {
    const client = new QueryClient();
    const { rerender } = render(<TestApp client={client} path="/" />);
    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());

    // Another tab narrows the picker to one project.
    act(() => {
      localStorage.setItem(SIDEBAR_PROJECT_SCOPE_STORAGE_KEY, "project");
      window.dispatchEvent(new StorageEvent("storage", { key: SIDEBAR_PROJECT_SCOPE_STORAGE_KEY, newValue: "project" }));
    });
    await waitFor(() => expect(within(tray()).getByText("1")).toBeInTheDocument());

    // Sidekick side panel uses ProjectContext directly even when sidebar scope is "all".
    act(() => {
      writeSidebarProjectScope("all");
    });
    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    mocks.presentation.sidebar = true;
    rerender(<TestApp client={client} path="/sidekick" />);
    await waitFor(() => expect(within(tray()).getByText("1")).toBeInTheDocument());

    // Projects switched off keeps lastProjectId rather than calling inboxListAll.
    mocks.presentation.sidebar = false;
    rerender(<TestApp client={client} path="/" />);
    await waitFor(() => expect(within(tray()).getByText("3")).toBeInTheDocument());
    mocks.calls.length = 0;
    mocks.project.enabled = false;
    mocks.project.lastProjectId = "default";
    rerender(<TestApp client={client} path="/" />);
    await waitFor(() => expect(within(tray()).getByText("1")).toBeInTheDocument());
    expect(mocks.calls.some((call) => call.method === "operator.inboxListAll")).toBe(false);
    expect(
      mocks.calls.some((call) => call.method === "operator.inboxList" && call.params.projectId === "default"),
    ).toBe(true);
  });
});
