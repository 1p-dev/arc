import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Where a row goes when pressed (the bell's handlers, moved into the Inbox): a routed reply alert opens its chat and
 * is cleared; job mail is marked read and opens its chat (or the job's team); a page-opening action (`open_path`) runs
 * directly through the action runner; an action that sends a message or changes settings (`open_chat`, `site_assist`,
 * `restore_settings`) opens the entry so the person reads it and presses its button; any other entry opens in the entry view.
 */
const mocks = vi.hoisted(() => ({
  phone: false,
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  navigateInProject: vi.fn(),
  runAction: vi.fn(async () => undefined),
  markRead: vi.fn(async () => true),
  gatewayRequest: vi.fn(async (method: string, params?: { sessionKey?: string }) =>
    method === "session_index.get" ? { ok: true, payload: { session: mocks.catalogue.get(params?.sessionKey ?? "") ?? null } } : { ok: true },
  ),
  getJob: vi.fn(async () => null as unknown),
  play: vi.fn(async (_tone?: string) => undefined),
  messages: [] as Array<Record<string, unknown>>,
  catalogue: new Map<string, Record<string, unknown>>(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({
    id: "gateway",
    status: "connected",
    request: mocks.gatewayRequest,
    on: (event: string, handler: (payload: unknown) => void) => {
      let set = mocks.listeners.get(event);
      if (!set) {
        set = new Set();
        mocks.listeners.set(event, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  }),
}));

vi.mock("@/gateway/execApprovals", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/execApprovals")>()),
  useExecApprovals: () => ({ approvals: [], overdue: [], expired: [], resolvingId: null, resolve: vi.fn() }),
}));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useAgentsMonitor: () => ({
    data: {
      agents: [
        { id: "ready", name: "Ready" },
        { id: "planner", name: "Lumi", identity: { avatarUrl: "https://example.test/lumi.png" } },
      ],
    },
    loading: false,
    error: null,
  }),
}));

vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useJobsApi: () => ({ getJob: mocks.getJob }),
  useOperatorInbox: () => ({ messages: mocks.messages, markRead: mocks.markRead }),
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
  useOperatorActionRunner: () => ({ runAction: mocks.runAction, openingRequestId: null }),
}));

vi.mock("@/hooks/useProjectAwareNavigate", () => ({
  useProjectAwareNavigate: () => mocks.navigateInProject,
  useSelectProjectForNavigation: () => vi.fn(),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, ready: true, allProjects: false, scopeProjectId: undefined, lastProjectId: undefined }),
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.phone }));

// The entry view (the real Thread and composer) has its own tests; here it only needs to show which entry opened.
vi.mock("@/components/inbox-unified/InboxEntryView", () => ({
  InboxEntryView: ({ entryId }: { entryId: string }) => <div data-testid="inbox-entry-view" data-entry-id={entryId} />,
}));

vi.mock("@/components/inbox-unified/inbox-sound", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/inbox-unified/inbox-sound")>()),
  playAlertSound: mocks.play,
}));

vi.mock("@/lib/inbox/useInboxList", async () => ({
  useInboxList: (await import("./helpers/inbox-fake-list")).useFakeInboxList,
}));

import { location, openPanel, openRow, renderInboxApp, resetFakeInboxList, row, section, setInboxEntries, tray } from "./helpers/inbox-unified";
import OperatorInbox from "@/components/OperatorInbox";
import { InboxSourcesProvider } from "@/components/inbox-unified/InboxSources";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import { openInbox, resetInboxPanelForTests } from "@/lib/inbox/inbox-open";
import { whenLabel } from "@/components/inbox-unified/inbox-items";
import {
  INBOX_PANEL_ENTRY_HEIGHT,
  INBOX_PANEL_ENTRY_WIDTH,
  INBOX_PANEL_LIST_HEIGHT,
  INBOX_PANEL_LIST_WIDTH,
  INBOX_PANEL_MAX_HEIGHT,
} from "@/components/inbox-unified/InboxSurfaces";
import InboxRoute from "@/pages/Inbox";

function PhoneLocationProbe() {
  const loc = useLocation();
  return <p data-testid="phone-location">{loc.pathname}</p>;
}

function emitWebAlert(payload: unknown) {
  for (const handler of mocks.listeners.get("notification.web.alert") ?? []) handler(payload);
}

const panelOpen = () => document.querySelector("[data-inbox-panel]") !== null;

function entry(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    token: `token-${id}`,
    question: `Entry ${id}`,
    source: { kind: "agent", agentId: "passthrough" },
    urgency: "normal",
    channels: ["in-app"],
    status: "pending",
    expectReply: true,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...extra,
  };
}

const message = {
  id: "message-1",
  jobId: "job-1",
  fromAgentId: "orchestrator",
  toAgentId: "operator",
  subject: "Existing session update",
  bodyPreview: "Review the existing session.",
  sessionKeyHint: "agent:writer:aa:session-1",
  sentAt: new Date(Date.now() - 120_000).toISOString(),
  readBy: [] as string[],
  projectId: "project-b",
};

beforeEach(() => {
  resetFakeInboxList();
  resetInboxPanelForTests();
  mocks.phone = false;
  mocks.listeners.clear();
  mocks.navigateInProject.mockClear();
  mocks.runAction.mockClear();
  mocks.markRead.mockReset().mockResolvedValue(true);
  mocks.gatewayRequest.mockClear();
  mocks.getJob.mockReset().mockResolvedValue(null);
  mocks.play.mockClear();
  mocks.messages = [];
  mocks.catalogue.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

describe("Routed reply alerts (N-10)", () => {
  const reply = {
    type: "deliver",
    kind: "reply",
    level: "normal",
    tags: ["source:agent", "kind:reply", "recipient:operator", "channel:in-app", "project:proj-1"],
    chatId: "agent:ready:webchat:6f0c2d5e",
    senderAgentId: "ready",
    expectReply: false,
    ts: Date.now(),
  };

  it("shows as an Updates row that rings, opens its chat on click and is cleared", () => {
    renderInboxApp();
    act(() => emitWebAlert(reply));

    expect(mocks.play).toHaveBeenCalledWith("positive");
    // An update: counted nowhere.
    expect(tray()).toHaveAccessibleName("Inbox");
    openPanel();
    const listed = within(section("Updates")).getByText("Ready replied");
    expect(listed.closest("[data-inbox-row]")?.getAttribute("data-inbox-row")).toBe("reply:agent:ready:webchat:6f0c2d5e");

    openRow("reply:agent:ready:webchat:6f0c2d5e");
    expect(mocks.navigateInProject).toHaveBeenCalledWith("/chat/agent/ready/webchat/6f0c2d5e", "proj-1");
    expect(panelOpen()).toBe(false);
    openPanel();
    expect(row("reply:agent:ready:webchat:6f0c2d5e")).toBeNull();
  });

  it("names its chat and shows the reply's first line, from the chat's catalogue row", async () => {
    mocks.catalogue.set(reply.chatId, {
      sessionKey: reply.chatId,
      title: "ARC Local",
      pinLabel: null,
      lastText: "That's open now: a new planning session on Fable 5.2, [Courier standing planning](/chat/x)\n\nMore below.",
    });
    renderInboxApp();
    act(() => emitWebAlert(reply));
    openPanel();

    const listed = await within(section("Updates")).findByText("Ready replied in ARC Local");
    const replyRow = listed.closest("[data-inbox-row]") as HTMLElement;
    expect(within(replyRow).getByText("That's open now: a new planning session on Fable 5.2, Courier standing planning")).toBeInTheDocument();
    expect(within(replyRow).queryByText(/More below/)).toBeNull();
  });

  it("keeps one row per chat, the newest", () => {
    renderInboxApp();
    act(() => {
      emitWebAlert(reply);
      emitWebAlert({ ...reply, ts: Date.now() + 1 });
    });
    openPanel();
    expect(document.querySelectorAll('[data-inbox-row^="reply:"]')).toHaveLength(1);
  });

  it("ignores web alerts that are not replies", () => {
    renderInboxApp();
    act(() => {
      emitWebAlert({ type: "deliver", kind: "question", itemId: "op_1", level: "normal", expectReply: true, ts: Date.now() });
      emitWebAlert({ type: "update", itemId: "op_1", outcome: "answered", ts: Date.now() });
    });
    openPanel();
    expect(document.querySelector('[data-inbox-row^="reply:"]')).toBeNull();
    expect(mocks.play).not.toHaveBeenCalled();
  });
});

describe("Job mail", () => {
  it("lists unread mail and opens its chat, marking it read", async () => {
    mocks.messages = [message];
    renderInboxApp();
    openPanel();
    expect(within(section("Updates")).getByText("Existing session update")).toBeInTheDocument();

    openRow("mail:message-1");
    await waitFor(() => expect(mocks.navigateInProject).toHaveBeenCalledWith("/chat/agent/writer/aa/session-1", "project-b"));
    expect(mocks.markRead).toHaveBeenCalledWith(["message-1"]);
    expect(panelOpen()).toBe(false);
    // Opened mail leaves the list at once: the list never only grows.
    openPanel();
    expect(row("mail:message-1")).toBeNull();
  });

  it("opens the job's team when no chat can be found for it", async () => {
    mocks.messages = [{ ...message, sessionKeyHint: undefined }];
    renderInboxApp();
    openPanel();
    openRow("mail:message-1");
    await waitFor(() => expect(mocks.navigateInProject).toHaveBeenCalledWith("/jobs/job-1/team", "project-b"));
    expect(mocks.getJob).toHaveBeenCalledWith("job-1");
  });

  it("puts a failure under Needs you and counts it", () => {
    mocks.messages = [{ ...message, alertKind: "task_failure", subject: "Task failed: build" }];
    renderInboxApp();
    expect(tray()).toHaveAccessibleName("Inbox, 1 unread, 1 waiting for you");
    openPanel();
    expect(within(section("Needs you")).getByText("Task failed: build")).toBeInTheDocument();
  });

  it("does not list mail already read", () => {
    mocks.messages = [{ ...message, readBy: ["operator"] }];
    renderInboxApp();
    openPanel();
    expect(row("mail:message-1")).toBeNull();
  });
});

describe("Action prompts: sending or changing actions open the entry, page links open directly", () => {
  const openChatAction = {
    kind: "open_chat",
    agentId: "main",
    prompt: "Load the organize-projects skill.",
    label: "Review Projects",
    projectId: "00000000-0000-0000-0000-000000000000",
    hidden: true,
  };
  const entryFirstActions: Array<[string, Record<string, unknown>]> = [
    ["open chat", openChatAction],
    ["Help (site assist)", { kind: "site_assist", prompt: "Fix passthrough model routing now.", label: "Fix with Arc" }],
    ["restore settings", { kind: "restore_settings", label: "Restore my settings" }],
  ];

  for (const [name, action] of entryFirstActions) {
    it(`a ${name} row opens the entry in the pop-up without running its action`, async () => {
      setInboxEntries([entry("request-1", { action })]);
      renderInboxApp();
      openPanel();
      expect(mocks.runAction).not.toHaveBeenCalled();

      openRow("entry:request-1");
      const view = await screen.findByTestId("inbox-entry-view");
      expect(view.getAttribute("data-entry-id")).toBe("request-1");
      expect(mocks.runAction).not.toHaveBeenCalled();
      expect(panelOpen()).toBe(true);
      expect(location()).toBe("/");
    });
  }

  it("a safe open_path row still opens its page directly and marks it read", async () => {
    const action = { kind: "open_path", path: "/jobs/job-1", label: "Open job" };
    setInboxEntries([entry("request-path", { action })]);
    renderInboxApp();
    openPanel();

    openRow("entry:request-path");
    await waitFor(() => expect(mocks.runAction).toHaveBeenCalledTimes(1));
    expect(mocks.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "request-path", action }));
    expect(mocks.gatewayRequest).toHaveBeenCalledWith("operator.markNoticesRead", { requestIds: ["request-path"] });
    expect(screen.queryByTestId("inbox-entry-view")).toBeNull();
    expect(location()).toBe("/");
  });

  it("opens an action notice as an entry on the phone page, returns with Backspace, and still runs safe open_path directly", async () => {
    mocks.phone = true;
    const openPathAction = { kind: "open_path", path: "/jobs/job-1", label: "Open job" };
    setInboxEntries([
      entry("request-chat", { expectReply: false, action: openChatAction }),
      entry("request-path", { action: openPathAction }),
    ]);
    render(
      <MemoryRouter initialEntries={["/inbox"]}>
        <InboxSourcesProvider>
          <PhoneLocationProbe />
          <Routes>
            <Route path="/inbox" element={<InboxRoute />} />
            <Route path="/inbox/:segment" element={<InboxRoute />} />
          </Routes>
        </InboxSourcesProvider>
      </MemoryRouter>,
    );

    const chatButton = row("entry:request-chat")?.querySelector("button");
    expect(chatButton?.tagName).toBe("BUTTON");
    expect(chatButton?.getAttribute("type")).toBe("button");

    openRow("entry:request-chat");
    const view = await screen.findByTestId("inbox-entry-view");
    expect(view.getAttribute("data-entry-id")).toBe("request-chat");
    expect(screen.getByTestId("phone-location").textContent).toBe("/inbox/request-chat");
    expect(mocks.runAction).not.toHaveBeenCalled();

    const backEvent = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(backEvent);
    });
    expect(screen.getByTestId("phone-location").textContent).toBe("/inbox");
    expect(screen.queryByTestId("inbox-entry-view")).toBeNull();
    expect(mocks.runAction).not.toHaveBeenCalled();

    openRow("entry:request-path");
    await waitFor(() => expect(mocks.runAction).toHaveBeenCalledTimes(1));
    expect(mocks.runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "request-path", action: openPathAction }));
  });

  it("opens an action notice as an entry inside the phone sheet without running its action", async () => {
    mocks.phone = true;
    setInboxEntries([entry("request-sheet", { expectReply: false, action: openChatAction })]);
    render(
      <MemoryRouter initialEntries={["/"]}>
        <InboxSourcesProvider>
          <OperatorInbox />
        </InboxSourcesProvider>
      </MemoryRouter>,
    );

    fireEvent.click(tray());
    await waitFor(() => expect(document.querySelector("[data-bell-sheet]")).not.toBeNull());
    openRow("entry:request-sheet");

    const view = await screen.findByTestId("inbox-entry-view");
    expect(view.getAttribute("data-entry-id")).toBe("request-sheet");
    expect(mocks.runAction).not.toHaveBeenCalled();
  });

  it("an entry with no runnable action opens in the panel's entry view, and the page stays", async () => {
    setInboxEntries([entry("request-2", { action: { kind: "open_path", path: "//evil.example" } })]);
    renderInboxApp();
    openPanel();
    const before = location();
    openRow("entry:request-2");
    const view = await screen.findByTestId("inbox-entry-view");
    expect(view.getAttribute("data-entry-id")).toBe("request-2");
    expect(mocks.runAction).not.toHaveBeenCalled();
    expect(panelOpen()).toBe(true);
    expect(location()).toBe(before);
  });
});

describe("The Inbox panel's place", () => {
  it("covers the whole viewport, the sidebar included, and is not placed by the sidebar's width", () => {
    renderInboxApp();
    openPanel();
    const dim = document.querySelector("[data-inbox-panel-dim]") as HTMLElement;
    const panel = document.querySelector("[data-inbox-panel]") as HTMLElement;
    expect(dim).toHaveClass("fixed", "inset-0");
    expect(dim.style.left).toBe("");
    expect(panel).toHaveClass("fixed", "left-1/2", "top-1/2");
    expect(panel.style.left).toBe("");
    // Above the page's own layers (a chat's tabs sit at z-40 at most): the modal layer is z-50.
    expect(panel.closest("[data-player-one-modal-layer]")).toHaveClass("z-50");
  });

  it("sizes to content for the list (760 × fit-content, max 88vh) and widens for an open entry (816 × 88vh)", async () => {
    setInboxEntries([entry("request-size", { question: "Check modal sizes?" })]);
    renderInboxApp();
    openPanel();
    const panel = document.querySelector("[data-inbox-panel]") as HTMLElement;
    expect(panel).toHaveAttribute("data-inbox-panel-mode", "list");
    expect(panel).toHaveClass("h-fit", "max-h-[88vh]");
    expect(panel.style.maxHeight).toBe(INBOX_PANEL_MAX_HEIGHT);
    // jsdom's style parser drops `min()` and `fit-content`, so those values are pinned via the exported constants.
    expect(INBOX_PANEL_LIST_WIDTH).toBe("min(760px, calc(100vw - 64px))");
    expect(INBOX_PANEL_LIST_HEIGHT).toBe("fit-content");
    expect(INBOX_PANEL_ENTRY_WIDTH).toBe("min(816px, calc(100vw - 64px))");
    expect(INBOX_PANEL_ENTRY_HEIGHT).toBe("88vh");
    expect(INBOX_PANEL_MAX_HEIGHT).toBe("88vh");

    openRow("entry:request-size");
    await screen.findByTestId("inbox-entry-view");
    expect(panel).toHaveAttribute("data-inbox-panel-mode", "entry");
    expect(panel).toHaveClass("h-[88vh]", "max-h-[88vh]");
    expect(panel.style.height).toBe(INBOX_PANEL_ENTRY_HEIGHT);
    expect(panel.style.maxHeight).toBe(INBOX_PANEL_MAX_HEIGHT);
  });
});

describe("Waiting entries: their age, and leaving when settled elsewhere", () => {
  const HOUR = 3_600_000;

  it("shows how long ago an entry was asked, never its deadline", () => {
    setInboxEntries([
      entry("asked-14h", {
        question: "Ship the release notes?",
        createdAt: new Date(Date.now() - 14 * HOUR).toISOString(),
        updatedAt: new Date(Date.now() - 14 * HOUR).toISOString(),
        // A deadline still ahead, as most waiting entries have.
        deadline: new Date(Date.now() + 2 * HOUR).toISOString(),
      }),
    ]);
    renderInboxApp();
    openPanel();
    const listed = row("entry:asked-14h") as HTMLElement;
    expect(within(listed).getByText("14h")).toBeInTheDocument();
    expect(within(listed).queryByText("0m")).toBeNull();
  });

  it("drops an entry closed elsewhere from Needs you at once, even with the pointer and focus on the list", () => {
    setInboxEntries([entry("stays", { question: "Still waiting?" }), entry("closed-elsewhere", { question: "Done already?" })]);
    renderInboxApp();
    openPanel();
    const listed = row("entry:stays") as HTMLElement;
    const button = listed.querySelector("button") as HTMLButtonElement;
    // The person is reading the list: the pointer over it and focus inside, so new rows are held.
    act(() => {
      fireEvent.pointerOver(button);
      button.focus();
    });
    expect(row("entry:closed-elsewhere")).not.toBeNull();

    // An agent closes one; the list reads again.
    act(() => setInboxEntries([entry("stays", { question: "Still waiting?" })]));
    expect(row("entry:closed-elsewhere")).toBeNull();
    expect(row("entry:stays")).not.toBeNull();
    expect(document.activeElement).toBe(button);
  });
});

describe("A row reads on its own", () => {
  it("puts the title on its own line, the one-liner under it, and who, project, tag and due under that", () => {
    const due = new Date(Date.now() + 90 * 60_000);
    // The row's own label (unit-tested across midnight in inbox-items.test.ts), so this reads the same at any hour.
    const dueLabel = `Due ${whenLabel(due.getTime(), Date.now())}`;
    setInboxEntries([
      entry("own-lines", {
        question: "Ship the release notes?",
        tagline: "The notes for this week's release are ready for a look",
        source: { kind: "agent", agentId: "ready" },
        projectName: "Website",
        tags: ["release"],
        deadline: due.toISOString(),
      }),
    ]);
    renderInboxApp();
    openPanel();
    const listed = row("entry:own-lines") as HTMLElement;

    expect(listed.querySelector("[data-inbox-title]")?.textContent).toBe("Ship the release notes?");
    expect(listed.querySelector("[data-inbox-line]")?.textContent).toBe("The notes for this week's release are ready for a look");
    expect(within(listed).getByText("Ready").parentElement?.textContent).toBe(`Ready · Website · #release · ${dueLabel}`);
    // The agent's own face, not an initial.
    expect(listed.querySelector("img")?.getAttribute("src")).toBe(getAgentAvatarUrl({ id: "ready", name: "Ready", identity: null }));
  });

  it("says in one word that it needs his answer, with a red dot, and never Question", () => {
    setInboxEntries([entry("asks", { question: "Keep the old build?" })]);
    renderInboxApp();
    openPanel();
    const listed = row("entry:asks") as HTMLElement;
    const word = within(listed).getByText("Needs your answer");
    expect(word.getAttribute("data-inbox-state")).toBe("ask");
    expect(within(listed).queryByText("Question")).toBeNull();
  });

  it("says when he has replied and the agent is working, and when the agent has replied", () => {
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    setInboxEntries([
      entry("working", { question: "Move the backup window?", replyTurnAt: at(2) }),
      entry("answered-back", { question: "Pick the new name?", replyTurnAt: at(30), agentRepliedAt: at(5) }),
    ]);
    renderInboxApp();
    openPanel();
    expect(within(row("entry:working") as HTMLElement).getByText("You replied · working").getAttribute("data-inbox-state")).toBe("working");
    expect(within(row("entry:answered-back") as HTMLElement).getByText("New reply").getAttribute("data-inbox-state")).toBe("new");
  });

  it("draws the sender mark consistently in the list: letter for Arc and flows, picture for a roster agent", () => {
    setInboxEntries([
      entry("arc-system", { question: "Switch your default model?", source: { kind: "agent", agentId: "system" } }),
      entry("flow-plain", {
        question: "Approve invoice?",
        source: { kind: "flow", runId: "r-1", dispatchId: "d-1", stepName: "approve", flowName: "Invoice approval" },
      }),
      entry("flow-owned", {
        question: "Approve deploy?",
        source: { kind: "flow", runId: "r-2", dispatchId: "d-2", stepName: "approve", flowName: "Deploy gate", ownerAgentId: "planner" },
      }),
      entry("roster-agent", { question: "Merge the fix?", source: { kind: "agent", agentId: "planner" } }),
    ]);
    renderInboxApp();
    openPanel();

    const arcRow = row("entry:arc-system") as HTMLElement;
    expect(within(arcRow).getByText("Arc")).toBeInTheDocument();
    expect(arcRow.querySelector("img")).toBeNull();
    expect(arcRow.querySelector("button")?.children[1]?.textContent).toBe("A");

    const flowPlainRow = row("entry:flow-plain") as HTMLElement;
    expect(within(flowPlainRow).getByText("Invoice approval")).toBeInTheDocument();
    expect(flowPlainRow.querySelector("img")).toBeNull();
    expect(flowPlainRow.querySelector("button")?.children[1]?.textContent).toBe("I");

    const flowOwnedRow = row("entry:flow-owned") as HTMLElement;
    expect(within(flowOwnedRow).getByText("Deploy gate")).toBeInTheDocument();
    expect(flowOwnedRow.querySelector("img")).toBeNull();
    expect(flowOwnedRow.querySelector("button")?.children[1]?.textContent).toBe("D");

    const agentRow = row("entry:roster-agent") as HTMLElement;
    expect(within(agentRow).getByText("Lumi")).toBeInTheDocument();
    expect(agentRow.querySelector("img")?.getAttribute("src")).toBe("https://example.test/lumi.png");
  });
});

describe("The Inbox panel opened from an app iframe", () => {
  it("moves focus onto the panel surface so Escape closes it and returns focus to the iframe", async () => {
    setInboxEntries([entry("from-app", { question: "Approve the rollout?" })]);
    const view = renderInboxApp();
    const frame = document.createElement("iframe");
    frame.title = "Live arc";
    frame.tabIndex = 0;
    view.container.appendChild(frame);
    frame.focus();
    expect(document.activeElement).toBe(frame);

    act(() => openInbox());
    const panel = document.querySelector("[data-inbox-panel]") as HTMLElement;
    expect(panel).not.toBeNull();
    // Focus leaves the app iframe onto the dialog container itself (no child button focus ring), so Escape reaches the dialog.
    await waitFor(() => expect(document.activeElement).toBe(panel));

    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(panelOpen()).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(frame));
  });

  it("also closes on Escape and returns focus to the iframe when opened directly on an entry", async () => {
    setInboxEntries([entry("from-activity", { question: "Ship the migration?" })]);
    const view = renderInboxApp();
    const frame = document.createElement("iframe");
    frame.title = "Live arc";
    frame.tabIndex = 0;
    view.container.appendChild(frame);
    frame.focus();
    expect(document.activeElement).toBe(frame);

    act(() => openInbox("from-activity"));
    const panel = document.querySelector("[data-inbox-panel]") as HTMLElement;
    expect(panel).not.toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(panel));

    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(panelOpen()).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(frame));
  });
});
