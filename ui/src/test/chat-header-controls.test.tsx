/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SESSION_KEY = "agent:researcher:thread-1";
const NOW = new Date("2026-07-13T12:00:00.000Z");

const state = vi.hoisted(() => ({
  agents: [{ id: "researcher", name: "Research Agent" }],
  archived: false,
  chatTitle: "Roadmap review",
  continueSession: vi.fn(),
  folders: {
    folders: [{
      id: "folder-one",
      folderId: "folder-one",
      projectId: "project-a",
      name: "Folder one",
      parentId: null,
    }],
    assign: { "agent:researcher:thread-1": "folder-one" } as Record<string, string>,
    pinnedOrder: [] as string[],
    pinnedMode: "default" as const,
    foldersHidden: false,
    assignChat: vi.fn(),
    assignScopedChats: vi.fn(),
    createFolder: vi.fn(),
    createFolderInProject: vi.fn(),
    foldersForProject: vi.fn(() => []),
    folderOf: vi.fn(() => "folder-one" as string | null),
    setPinnedOrder: vi.fn(),
    setPinnedMode: vi.fn(),
    setFoldersHidden: vi.fn(),
  },
  forkSession: vi.fn(),
  folderHook: vi.fn(),
  allFolderHook: vi.fn(),
  gateway: { status: "connected", request: vi.fn() },
  group: {
    rootKey: "agent:researcher:thread-1",
    activeKey: "agent:researcher:thread-1",
    members: [] as Array<{
      key: string;
      agentId: string;
      parentKey?: string;
      childKeys: string[];
      role: "root" | "child";
      depth: number;
    }>,
  },
  renameSession: vi.fn(),
  projects: [
    { id: "project-a", name: "Project A" },
    { id: "project-b", name: "Project B" },
  ],
  projectScope: {
    enabled: true,
    ready: true,
    allProjects: false,
    lastProjectId: "project-a",
  },
  setChatTitle: vi.fn(),
  showInline: false,
  toggleSubagentChats: vi.fn(),
  teamMessagesOffered: false,
  teamDisplayMode: "show" as "show" | "compact" | "hide",
  setTeamDisplayMode: vi.fn(async (_mode: string) => true),
  // The modal's tab list: empty in production until a tab is added, so a test that
  // wants the gear gives it placeholder tabs here.
  settingsTabs: [] as Array<{
    id: string;
    label: string;
    component: () => unknown;
    appliesTo: () => boolean;
  }>,
}));

vi.mock("@/components/chat-settings/tabs", () => ({
  get CHAT_SETTINGS_TABS() {
    return state.settingsTabs;
  },
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: () => "researcher",
  useSession: () => ({
    activeSession: { key: "agent:researcher:thread-1" },
    chatTitle: state.chatTitle,
    continueSession: state.continueSession,
    forkSession: state.forkSession,
    setChatTitle: state.setChatTitle,
  }),
}));

vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({
    showInline: state.showInline,
    toggle: state.toggleSubagentChats,
  }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    ...state.projectScope,
    projects: state.projects,
    pinnedProjectIds: new Set<string>(),
  }),
}));

// The folders' cache is keyed by the operator's name, read from their contact card.
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "tester", initials: "T", cardPath: "/manage/contacts", ready: true }),
  useOperatorTeamChatDisplay: () => ({ mode: state.teamDisplayMode, setMode: state.setTeamDisplayMode }),
}));

// Whether this chat offers the team message display (it applies here and the
// thread holds team messages) is the thread's to say.
vi.mock("@/components/chat/TeamChatRuns", () => ({
  useTeamChatRuns: () => ({ offered: state.teamMessagesOffered }),
}));

vi.mock("@/hooks/useChatFolders", () => ({
  useChatFolders: (...args: unknown[]) => {
    state.folderHook(...args);
    return state.folders;
  },
  useAllProjectChatFolders: (...args: unknown[]) => {
    state.allFolderHook(...args);
    return state.folders;
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: state.gateway.status, error: null }),
}));

vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));

vi.mock("@/monitors/hooks", () => ({
  renameSession: state.renameSession,
  useAgentList: () => state.agents,
  useSessionGroup: () => state.group,
}));

import { ChatHeaderControls } from "@/components/assistant-ui/thread/ChatHeaderControls";
import { ChatControlsDock } from "@/components/assistant-ui/thread/ChatControlsDock";
import { ChatLiveCallCorner } from "@/components/assistant-ui/thread/ChatLiveCallCorner";
import { NowContext } from "@/components/assistant-ui/thread/contexts";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import { LIVE_CALL_BADGE_LABEL } from "@/components/chat/LiveCallBadge";
import { publishTelephonyCalls, resetTelephonyCallStoreForTests } from "@/lib/telephony-call-store";
import type { TelephonyCallRecord } from "@/lib/telephony-calls";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";
import { shareRow } from "./helpers/sharing-fixtures";

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Location">{location.pathname}</output>;
}

function AddressProbe() {
  const location = useLocation();
  return <output aria-label="Address">{`${location.pathname}${location.search}`}</output>;
}

function renderControls({
  withLocation = false,
  withAddress = false,
  entry = "/chat/agent/researcher/thread-1",
  readOnly = false,
  onOpenPreview,
  sessionKey = SESSION_KEY,
  flat = false,
  folded = false,
}: {
  withLocation?: boolean;
  withAddress?: boolean;
  entry?: string;
  readOnly?: boolean;
  onOpenPreview?: () => void;
  sessionKey?: string;
  flat?: boolean;
  /** As Thread docks them where there is no room beside the input: one ⋮. */
  folded?: boolean;
} = {}) {
  const controls = (
    <ChatHeaderControls
      sessionKey={sessionKey}
      readOnly={readOnly}
      onOpenPreview={onOpenPreview}
      flat={flat}
    />
  );
  return render(
    <MemoryRouter
      initialEntries={[entry]}
      future={{ v7_relativeSplatPath: true, v7_startTransition: true }}
    >
      <NowContext.Provider value={NOW}>
        {folded ? (
          <ChatControlsDock placement="fold" columnClass="" readOnly={readOnly}>{controls}</ChatControlsDock>
        ) : controls}
        {withLocation && <LocationProbe />}
        {withAddress && <AddressProbe />}
      </NowContext.Provider>
    </MemoryRouter>,
  );
}

async function waitForSessionMeta() {
  await waitFor(() => {
    expect(state.setChatTitle).toHaveBeenCalledWith("Roadmap review");
  });
}

async function openActions() {
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Chat actions" }), {
      button: 0,
      ctrlKey: false,
    });
    await Promise.resolve();
  });
  await screen.findByRole("menu");
}

beforeEach(() => {
  vi.clearAllMocks();
  clearSessionIndexReadCache(state.gateway as never);
  state.archived = false;
  state.chatTitle = "Roadmap review";
  state.showInline = false;
  state.teamMessagesOffered = false;
  state.teamDisplayMode = "show";
  state.settingsTabs = [];
  state.setTeamDisplayMode.mockImplementation(async () => true);
  state.projectScope = {
    enabled: true,
    ready: true,
    allProjects: false,
    lastProjectId: "project-a",
  };
  state.group = {
    rootKey: SESSION_KEY,
    activeKey: SESSION_KEY,
    members: [],
  };

  state.gateway.request.mockImplementation(async (method: string) => {
    if (method === "session_index.get") {
      return {
        ok: true,
        payload: {
          session: {
            agentId: "researcher",
            projectId: "project-a",
            createdAt: "2026-07-10T08:00:00.000Z",
            lastTextAt: "2026-07-13T10:00:00.000Z",
            messageCount: 8,
            model: "openai/gpt-5",
            isArchived: state.archived,
            title: "Roadmap review",
          },
        },
      };
    }
    return { ok: true, payload: {} };
  });
  state.renameSession.mockImplementation(
    async (gateway: typeof state.gateway, sessionKey: string, title: string) => {
      const result = await gateway.request("sessions.title.set", { sessionKey, title });
      return result.ok === true;
    },
  );
  state.forkSession.mockResolvedValue({
    sessionKey: "agent:researcher:fork-42",
    messagesCopied: 4,
  });
  state.continueSession.mockResolvedValue(undefined);

  vi.stubGlobal("PointerEvent", MouseEvent);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(performance.now());
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ChatHeaderControls", () => {
  it("keeps read-only transcripts informational", async () => {
    renderControls({ readOnly: true });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).getAllByRole("button")).toHaveLength(1);
    expect(within(controls).getByRole("button", { name: "Chat information" })).toBeInTheDocument();
    expect(within(controls).queryByRole("button", { name: "Chat actions" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    expect(await screen.findByRole("heading", { name: "Roadmap review" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename chat" })).not.toBeInTheDocument();
  });

  it("renders the strip's controls (information, Share, actions) and shows the chat information", async () => {
    state.group.members = [
      {
        key: "agent:writer:child-1",
        agentId: "writer",
        parentKey: SESSION_KEY,
        childKeys: [],
        role: "child",
        depth: 1,
      },
    ];
    renderControls();
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).getAllByRole("button")).toHaveLength(3);
    const information = within(controls).getByRole("button", { name: "Chat information" });
    const actions = within(controls).getByRole("button", { name: "Chat actions" });
    expect(information).toHaveClass("rounded-full");
    expect(information.querySelector("svg")).toHaveClass("lucide-info");
    expect(actions.querySelector("svg")).toHaveClass("lucide-ellipsis-vertical");

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));

    expect(await screen.findByRole("heading", { name: "Roadmap review" })).toBeInTheDocument();
    expect(screen.getByText("Agent")).toBeInTheDocument();
    expect(screen.getByText("Research Agent")).toBeInTheDocument();
    const createdLabel = screen.getByText("Created");
    expect(createdLabel.nextElementSibling?.querySelector("time")).toHaveAttribute(
      "datetime",
      "2026-07-10T08:00:00.000Z",
    );
    expect(screen.getByText("Participating agents")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("Last message")).toBeInTheDocument();
    expect(screen.getByText("2h ago")).toBeInTheDocument();
  });

  // The right panel used to open only when the agent called `workspace_show`.
  // These pin the person's own way in: the Files item is present and calls back
  // when the chat workspace offers one, and stays away when it does not.
  it("opens the preview panel from the Files item at the top of the actions menu", async () => {
    const onOpenPreview = vi.fn();
    renderControls({ onOpenPreview });
    await waitForSessionMeta();
    await openActions();

    const items = screen.getAllByRole("menuitem");
    const files = screen.getByRole("menuitem", { name: "Files" });
    expect(items[0]).toBe(files);
    expect(files.querySelector("svg")).toHaveClass("lucide-folder-open");

    fireEvent.click(files);

    expect(onOpenPreview).toHaveBeenCalledTimes(1);
    // The menu closes first, as the bar's button used to close it.
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  });

  // Operator, 2026-11-13: "lets remove the files icon from the top left bar".
  it("has no Files button among the controls, only information, Share and actions", async () => {
    renderControls({ onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).queryByRole("button", { name: "Open files" })).not.toBeInTheDocument();
    expect(within(controls).queryByTitle("Files")).not.toBeInTheDocument();
    expect(
      within(controls).getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Chat information", "Share", "Chat actions"]);
  });

  // Frank, 2026-11-13: a vertical strip on the right of the chat input, four
  // buttons of one size (dev-skills/ui-design: buttons in one row share one
  // size). One column on the floating row's surface (B34), the shell's 32px
  // round icon buttons touching, the corner's 16px glyphs at its 1.75 stroke,
  // opaque, no frost.
  it("stands as one column on the floating row's surface, its buttons all the shell's 32px round button", async () => {
    renderControls({ onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(controls).toHaveAttribute("data-chat-controls", "strip");
    expect(controls).toHaveAttribute("role", "group");
    expect(controls).toHaveAccessibleName("Chat controls");
    for (const cls of ["shell-float", "pointer-events-auto", "flex", "flex-col", "w-8", "h-auto"]) {
      expect(controls, cls).toHaveClass(cls);
    }
    // ClearType (ruling 4): no translucent fill, no blur, no border ring; no gap, so the column is the buttons.
    expect(controls.className).not.toMatch(/backdrop|bg-background\/|\bborder\b|rounded-xl|shadow-sm|\bp[xy]?-|\bgap-/);

    const buttons = within(controls).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Chat information",
      "Share",
      "Chat actions",
    ]);
    for (const button of buttons) {
      for (const cls of [
        "relative", "h-8", "w-8", "rounded-full",
        "text-muted-foreground", "hover:bg-accent", "hover:text-foreground", "data-[state=open]:bg-accent",
      ]) {
        expect(button, cls).toHaveClass(cls);
      }
      expect(button).not.toHaveClass("h-[26px]");
      expect(button).not.toHaveClass("h-9");
      const glyph = button.querySelector("svg");
      expect(glyph).toHaveClass("h-4", "w-4");
      expect(glyph).toHaveAttribute("stroke-width", "1.75");
      // A finger's reach of 44px wide on a touch screen and none up or down,
      // since the buttons touch: a neighbour never takes another's press.
      const reach = button.querySelector("[data-shell-touch-reach]");
      expect(reach).toHaveAttribute("aria-hidden", "true");
      for (const cls of ["-left-1.5", "-right-1.5", "top-0", "bottom-0", "[@media(pointer:coarse)]:block"]) {
        expect(reach, cls).toHaveClass(cls);
      }
    }
  });

  // Frank, 2026-11-13: the information panel and the menu open upwards and to
  // the left, since nothing is below the input.
  it("opens the information panel and the menu above their buttons, running to the left", async () => {
    renderControls();
    await waitForSessionMeta();

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    const panel = await screen.findByRole("dialog", { name: "Chat information" });
    expect(panel).toHaveAttribute("data-side", "top");
    expect(panel).toHaveAttribute("data-align", "end");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Chat information" })).not.toBeInTheDocument());

    await openActions();
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-side", "top");
    expect(menu).toHaveAttribute("data-align", "end");
  });

  it("keeps the Sidekick bar's own sizes and order when flat", async () => {
    renderControls({ onOpenPreview: vi.fn(), flat: true });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(controls.className).toBe("pointer-events-auto flex items-center");
    // The bar is not the strip: Share stays first there, as it was.
    expect(
      within(controls).getAllByRole("button").map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Share", "Chat information", "Chat actions"]);
    for (const button of within(controls).getAllByRole("button")) {
      expect(button).toHaveClass("h-9", "w-9", "md:h-8", "md:w-8");
      expect(button.querySelector("[data-shell-touch-reach]")).toBeNull();
    }
  });

  it("offers no Files item when the surface has no panel to open", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.queryByRole("menuitem", { name: "Files" })).not.toBeInTheDocument();
  });

  // A read-only transcript has no actions menu, so its way to the files is a row
  // at the foot of the information panel.
  it("keeps the way to the files on a read-only transcript, in the information panel", async () => {
    const onOpenPreview = vi.fn();
    renderControls({ readOnly: true, onOpenPreview });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).getAllByRole("button")).toHaveLength(1);
    fireEvent.click(within(controls).getByRole("button", { name: "Chat information" }));
    fireEvent.click(await screen.findByRole("button", { name: "Files" }));

    expect(onOpenPreview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Roadmap review" })).not.toBeInTheDocument());
  });

  it("shows no Files row in a read-only information panel when there is no panel to open", async () => {
    renderControls({ readOnly: true });
    await waitForSessionMeta();

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });
    expect(screen.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();
  });

  it("shows the core actions without a subagent action for a plain chat", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Fork" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Hide from sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Move to folder…" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Move to project…" })).toBeInTheDocument();
    expect(screen.queryByText(/Subagent chats:/)).not.toBeInTheDocument();
  });

  it.each([
    {
      label: "a concrete project",
      scope: { enabled: true, ready: true, allProjects: false },
      organised: true,
    },
    {
      label: "All projects",
      scope: { enabled: true, ready: true, allProjects: true },
      organised: true,
    },
    {
      label: "an unresolved project scope",
      scope: { enabled: true, ready: false, allProjects: false },
      organised: false,
    },
    {
      label: "unresolved feature readiness",
      scope: { enabled: false, ready: false, allProjects: false },
      organised: false,
    },
    {
      label: "the Projects-disabled legacy view",
      scope: { enabled: false, ready: true, allProjects: true },
      organised: true,
    },
  ])("gates project organisation actions in $label", async ({ scope, organised }) => {
    state.projectScope = { ...state.projectScope, ...scope };
    renderControls();
    await waitForSessionMeta();

    expect(state.folderHook).toHaveBeenCalledWith(
      "tester",
      "project-a",
      organised && (!scope.enabled || !scope.allProjects),
    );
    expect(state.allFolderHook).toHaveBeenCalledWith(
      "tester",
      ["project-a", "project-b"],
      scope.enabled && scope.ready && scope.allProjects,
    );
    if (scope.enabled && scope.ready && scope.allProjects) {
      expect(state.folders.foldersForProject).toHaveBeenCalledWith("project-a");
    }
    await openActions();

    if (organised) {
      expect(screen.getByRole("menuitem", { name: "Pin" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Move to folder…" })).toBeInTheDocument();
    } else {
      expect(screen.queryByRole("menuitem", { name: "Pin" })).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Unpin" })).not.toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Move to folder…" })).not.toBeInTheDocument();
    }
    expect(screen.getByRole("menuitem", { name: "Hide from sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Move to project…" })).toBeInTheDocument();
  });

  it("fails closed while an All-project chat owner is unavailable", async () => {
    state.projectScope = {
      ...state.projectScope,
      allProjects: true,
    };
    state.gateway.request.mockImplementation(async (method: string) => {
      if (method === "session_index.get") {
        return {
          ok: true,
          payload: {
            session: {
              agentId: "researcher",
              createdAt: "2026-07-10T08:00:00.000Z",
              lastTextAt: "2026-07-13T10:00:00.000Z",
              title: "Roadmap review",
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    expect(() => renderControls()).not.toThrow();
    await waitForSessionMeta();
    await openActions();

    expect(state.folders.folderOf).not.toHaveBeenCalled();
    expect(state.folders.foldersForProject).not.toHaveBeenCalled();
    expect(screen.queryByRole("menuitem", { name: "Move to folder…" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Pin" })).toBeInTheDocument();
  });

  it.each([
    { archived: false, label: "Hide from sidebar", method: "session_index.archive" },
    { archived: true, label: "Unhide", method: "session_index.unarchive" },
  ])("uses the existing chat metadata request to $label", async ({ archived, label, method }) => {
    state.archived = archived;
    renderControls();
    await waitForSessionMeta();
    await openActions();

    fireEvent.click(screen.getByRole("menuitem", { name: label }));

    await waitFor(() => {
      expect(state.gateway.request).toHaveBeenCalledWith(method, { sessionKey: SESSION_KEY });
    });
    expect(
      state.gateway.request.mock.calls.filter(([calledMethod]) => calledMethod === "session_index.get"),
    ).toHaveLength(1);
  });

  it("keeps chat information open when switching directly from the actions menu", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();

    const information = screen.getByRole("button", { name: "Chat information" });
    fireEvent.pointerDown(information, { button: 0, ctrlKey: false });
    fireEvent.pointerUp(information, { button: 0, ctrlKey: false });
    fireEvent.click(information);

    expect(
      await screen.findByRole("dialog", { name: "Chat information" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps chat actions open when switching directly from chat information", async () => {
    renderControls();
    await waitForSessionMeta();
    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    await screen.findByRole("dialog", { name: "Chat information" });

    const actions = screen.getByRole("button", { name: "Chat actions" });
    await act(async () => {
      fireEvent.pointerDown(actions, { button: 0, ctrlKey: false });
      await Promise.resolve();
    });

    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(
      screen.queryByRole("dialog", { name: "Chat information" }),
    ).not.toBeInTheDocument();
  });

  it("opens the shared rename dialog from the pencil beside the title", async () => {
    renderControls();
    await waitForSessionMeta();
    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));

    fireEvent.click(await screen.findByRole("button", { name: "Rename chat" }));

    expect(screen.getByRole("dialog", { name: "Rename chat" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Chat title" })).toHaveValue("Roadmap review");
  });

  it.each([
    { showInline: false, label: "Subagent chats: Hidden" },
    { showInline: true, label: "Subagent chats: Shown" },
  ])("shows and toggles the shared $label action", async ({ showInline, label }) => {
    state.showInline = showInline;
    state.group.members = [
      {
        key: "agent:writer:child-1",
        agentId: "writer",
        parentKey: SESSION_KEY,
        childKeys: [],
        role: "child",
        depth: 1,
      },
    ];
    renderControls();
    await waitForSessionMeta();
    await openActions();

    const toggle = screen.getByRole("menuitemcheckbox", { name: label });
    expect(toggle).toHaveAttribute("aria-checked", String(showInline));
    expect(toggle).toHaveClass("cursor-pointer", "whitespace-nowrap");
    expect(screen.getByTestId("subagent-chats-checkbox")).toHaveClass(
      showInline ? "bg-primary" : "bg-muted/50",
    );
    fireEvent.click(toggle);

    expect(state.toggleSubagentChats).toHaveBeenCalledTimes(1);
  });

  it("offers no team message display in a chat without team messages", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.queryByText("Team messages, all chats")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
  });

  it("offers the team message display in a chat with team messages, ticks the mode in force, and sets another", async () => {
    state.teamMessagesOffered = true;
    state.teamDisplayMode = "compact";
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.getByText("Team messages, all chats")).toBeInTheDocument();
    const show = screen.getByRole("menuitemradio", { name: "Show" });
    const compact = screen.getByRole("menuitemradio", { name: "Compact" });
    const hide = screen.getByRole("menuitemradio", { name: "Hide" });
    expect(show).toHaveAttribute("aria-checked", "false");
    expect(compact).toHaveAttribute("aria-checked", "true");
    expect(hide).toHaveAttribute("aria-checked", "false");

    fireEvent.click(hide);
    await waitFor(() => expect(state.setTeamDisplayMode).toHaveBeenCalledWith("hide"));
  });

  it("renames the chat through the sessions.db title authority", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));

    expect(screen.getByRole("dialog", { name: "Rename chat" })).toBeInTheDocument();
    const input = screen.getByRole("textbox", { name: "Chat title" });
    expect(input).toHaveValue("Roadmap review");
    fireEvent.change(input, { target: { value: "Renamed roadmap" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(state.renameSession).toHaveBeenCalledWith(
        state.gateway,
        SESSION_KEY,
        "Renamed roadmap",
      );
    });
    expect(state.gateway.request).toHaveBeenCalledWith("sessions.title.set", {
      sessionKey: SESSION_KEY,
      title: "Renamed roadmap",
    });
  });

  // #754: Save on the title the dialog opened with is not a rename. Writing it
  // back stamped a generated title as the operator's own, for good.
  it("closes without writing when Save is pressed on the unchanged title (#754)", async () => {
    renderControls();
    await waitForSessionMeta();
    await openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));

    const input = screen.getByRole("textbox", { name: "Chat title" });
    expect(input).toHaveValue("Roadmap review");
    fireEvent.change(input, { target: { value: " Roadmap review  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Rename chat" })).not.toBeInTheDocument();
    });
    expect(state.renameSession).not.toHaveBeenCalled();
    expect(state.gateway.request).not.toHaveBeenCalledWith("sessions.title.set", expect.anything());
  });

  it("forks, continues and navigates to the new chat", async () => {
    renderControls({ withLocation: true });
    await waitForSessionMeta();
    await openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Fork" }));

    await waitFor(() => {
      expect(screen.getByLabelText("Location")).toHaveTextContent(
        "/chat/agent/researcher/fork-42",
      );
    });
    expect(state.forkSession).toHaveBeenCalledWith(SESSION_KEY);
    expect(state.continueSession).toHaveBeenCalledWith("agent:researcher:fork-42");
    expect(state.forkSession.mock.invocationCallOrder[0]).toBeLessThan(
      state.continueSession.mock.invocationCallOrder[0],
    );
  });
});

// Frank, 2026-11-13: "dont move the live call buttons". The badge keeps the
// conversation's top left (ChatLiveCallCorner, Thread's top-left slot) when the
// controls move to the strip beside the input; the Sidekick bar keeps it first
// in its row.
describe("the live telephone call badge", () => {
  const LIVE: TelephonyCallRecord = { callId: "call-1", direction: "inbound", provider: "vapi", ended: false };

  // Unmount before the reset notifies, so no subscriber updates outside act.
  afterEach(() => {
    cleanup();
    resetTelephonyCallStoreForTests();
  });

  function renderCorner(sessionKey = SESSION_KEY) {
    return render(<ChatLiveCallCorner sessionKey={sessionKey} />);
  }

  it("shows the pulsing badge with its label at the top left while a telephone call is live on this chat", () => {
    publishTelephonyCalls(SESSION_KEY, { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    const { container } = renderCorner();
    const corner = container.querySelector("[data-chat-live-call-corner]");
    // On the floating row's surface of its own, the badge as it stood in the old bar.
    expect(corner).toHaveClass("shell-float", "pointer-events-auto", "flex", "items-center", "px-1");
    const badge = corner?.querySelector("[data-live-call-badge]");
    expect(badge).not.toBeNull();
    expect(badge).toHaveClass("pl-2", "pr-1.5");
    expect(badge).toHaveTextContent("Live call");
    expect(badge).toHaveTextContent(LIVE_CALL_BADGE_LABEL.toLowerCase());
    expect(badge?.querySelector(".live-call-pulse")).not.toBeNull();
  });

  it("draws nothing once the call has ended, or for a call on another chat", () => {
    publishTelephonyCalls(SESSION_KEY, {
      calls: new Map([[LIVE.callId, { ...LIVE, ended: true }]]),
      live: null,
    });
    publishTelephonyCalls("agent:researcher:other", { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    const { container } = renderCorner();
    expect(container).toBeEmptyDOMElement();
  });

  it("is not in the strip beside the input, and leads the Sidekick bar's row", async () => {
    publishTelephonyCalls(SESSION_KEY, { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    renderControls();
    await waitForSessionMeta();
    expect(document.querySelector("[data-live-call-badge]")).toBeNull();
    cleanup();
    renderControls({ flat: true });
    await waitForSessionMeta();
    const bar = screen.getByTestId("chat-header-controls");
    expect(bar.firstElementChild).toHaveAttribute("data-live-call-badge");
  });
});

describe("Share", () => {
  const HOSTED_KEY = "agent:researcher:a2a:0123456789abcdef";

  function answerShares(rows: Array<Record<string, unknown>>) {
    const base = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "shares.list") return { ok: true, payload: { ok: true, shares: rows } };
      if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
      return base ? base(method, params) : { ok: true, payload: {} };
    });
  }

  afterEach(() => {
    resetSharesStoreForTest();
  });

  function openShareFromPill() {
    fireEvent.click(within(screen.getByTestId("chat-header-controls")).getByRole("button", { name: "Share" }));
  }

  it("the pill's Share button opens the share dialog, which says the chat stays private", async () => {
    renderControls();
    await waitForSessionMeta();
    openShareFromPill();
    const dialog = await screen.findByRole("dialog", { name: "Share" });
    expect(dialog).toHaveTextContent("This chat stays private. Only the files you turn on are shared.");
  });

  // The pill's Share button is the one way in: the actions menu carries no
  // Share… of its own, nor the old Invite to this chat, in any chat.
  it.each([
    ["a hosted chat", HOSTED_KEY],
    ["an ordinary chat", SESSION_KEY],
  ])("the actions menu has neither Share… nor Invite to this chat, in %s", async (_label, sessionKey) => {
    renderControls({ sessionKey });
    await openActions();
    expect(screen.getByRole("menuitem", { name: "Fork" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Share…" })).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Invite to this chat" })).not.toBeInTheDocument();
  });

  it("the Share button is always on the pill, the phone's box-and-arrow glyph, plain until the chat shares", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, state: "ended" })]);
    renderControls();
    await waitForSessionMeta();
    await waitFor(() => expect(state.gateway.request.mock.calls.some(([m]) => m === "shares.list")).toBe(true));
    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).getAllByRole("button")).toHaveLength(3);
    const share = within(controls).getByRole("button", { name: "Share" });
    expect(share).toHaveAttribute("data-share-pill");
    expect(share).not.toHaveAttribute("data-share-pill-sharing");
    expect(share.querySelector("svg")).toHaveClass("lucide-share");
    expect(share.querySelector("svg")).not.toHaveClass("lucide-share-2");
    expect(share.querySelector("[data-share-pill-badge]")).toBeNull();
    fireEvent.click(share);
    expect(await screen.findByRole("dialog", { name: "Share" })).toBeInTheDocument();
  });

  it("the icon wears the waiting count, caps it at 99+, and names members and requests", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, pendingRequests: 150 })]);
    renderControls();
    const pill = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-share-pill]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(pill.querySelector("[data-share-pill-badge]")?.textContent).toBe("99+");
    expect(pill.getAttribute("aria-label")).toBe("Sharing, 1 member, 99+ requests waiting");
  });

  it.each([
    ["NaN", Number.NaN],
    ["negative", -3],
  ])("a %s waiting count draws no badge", async (_label, count) => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, pendingRequests: count })]);
    renderControls();
    await waitFor(() => expect(document.querySelector("[data-share-pill]")).not.toBeNull());
    expect(document.querySelector("[data-share-pill-badge]")).toBeNull();
  });

  it("a hosted chat's Share dialog offers the chat kind and a chat elsewhere does not", async () => {
    renderControls({ sessionKey: HOSTED_KEY });
    openShareFromPill();
    const hosted = await screen.findByRole("dialog", { name: "Share" });
    expect(hosted.querySelector("[data-share-chat-invite]")).not.toBeNull();
    cleanup();
    renderControls();
    openShareFromPill();
    const ordinary = await screen.findByRole("dialog", { name: "Share" });
    expect(ordinary.querySelector("[data-share-chat-invite]")).toBeNull();
  });
});

// The gear, the actions menu's item and the information panel's link all open one "Chat settings" modal
// (private-repo/1p/plans/session-compaction-strategies/decisions/2026-nov/08-the-session-modal.md).
describe("Chat settings", () => {
  function withTabs() {
    state.settingsTabs = [
      { id: "alpha", label: "Alpha", component: () => <p>Alpha body</p>, appliesTo: () => true },
      { id: "beta", label: "Beta", component: () => <p>Beta body</p>, appliesTo: () => true },
    ];
  }

  it("offers nothing while no tab is in the list: no gear, no menu item, no link", async () => {
    renderControls();
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).queryByRole("button", { name: "Chat settings" })).not.toBeInTheDocument();
    fireEvent.click(within(controls).getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });
    expect(screen.queryByRole("link", { name: "Chat settings" })).not.toBeInTheDocument();
    await openActions();
    expect(screen.queryByRole("menuitem", { name: "Chat settings…" })).not.toBeInTheDocument();
  });

  // Frank, 2026-11-13: information, the gear, Share, then the actions menu, four buttons of one size.
  it("puts the gear second in the strip, after information and before Share and the actions menu, with the strip's own look", async () => {
    withTabs();
    renderControls();
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    const buttons = within(controls).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Chat information",
      "Chat settings",
      "Share",
      "Chat actions",
    ]);
    const gear = buttons[1];
    expect(gear).toHaveAttribute("title", "Chat settings");
    expect(gear.querySelector("svg")).toHaveClass("lucide-settings", "h-4", "w-4");
    expect(gear.querySelector("svg")).toHaveAttribute("stroke-width", "1.75");
    // One size for all four: 32px, and no other size of their own.
    for (const button of buttons) {
      const sizes = button.className.split(/\s+/).filter((name) => /^(h|w|size)-/.test(name));
      expect(sizes.sort(), button.getAttribute("aria-label") ?? "").toEqual(["h-8", "w-8"]);
    }
    for (const cls of ["relative", "h-8", "w-8", "rounded-full", "text-muted-foreground", "hover:bg-accent"]) {
      expect(gear, cls).toHaveClass(cls);
    }
    expect(gear.querySelector("[data-shell-touch-reach]")).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps the Sidekick bar's own sizes for the gear when flat", async () => {
    withTabs();
    renderControls({ flat: true });
    await waitForSessionMeta();

    const gear = screen.getByRole("button", { name: "Chat settings" });
    expect(gear).toHaveClass("h-9", "w-9", "md:h-8", "md:w-8");
    expect(gear.querySelector("[data-shell-touch-reach]")).toBeNull();
  });

  it("opens the modal from the gear and puts it in the address", async () => {
    withTabs();
    renderControls({ withAddress: true });
    await waitForSessionMeta();

    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByLabelText("Address").textContent).toBe("/chat/agent/researcher/thread-1?settings=alpha");
  });

  it("opens the modal from an item of the actions menu, which closes, and gives focus back to the dots", async () => {
    withTabs();
    renderControls();
    await waitForSessionMeta();
    await openActions();

    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toContain("Chat settings…");
    // After the moves and before the chat-wide switches.
    expect(items.indexOf("Chat settings…")).toBeGreaterThan(items.indexOf("Move to project…"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Chat settings…" }));

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());
  });

  it("links to the modal from the information panel, as a real link to the chat's own address", async () => {
    withTabs();
    renderControls({ withAddress: true });
    await waitForSessionMeta();
    const info = screen.getByRole("button", { name: "Chat information" });
    fireEvent.click(info);
    await screen.findByRole("heading", { name: "Roadmap review" });

    const link = screen.getByRole("link", { name: "Chat settings" });
    expect(link).toHaveAttribute("href", "/chat/agent/researcher/thread-1?settings=alpha");
    fireEvent.click(link);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
    // The panel closed behind the modal.
    expect(screen.queryByRole("heading", { name: "Roadmap review" })).not.toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(info).toHaveFocus());
    expect(screen.getByLabelText("Address").textContent).toBe("/chat/agent/researcher/thread-1");
  });

  it("keeps the rest of the chat's query in the link", async () => {
    withTabs();
    renderControls({ entry: "/chat/agent/researcher/thread-1?presentation=compact" });
    await waitForSessionMeta();
    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });

    expect(screen.getByRole("link", { name: "Chat settings" })).toHaveAttribute(
      "href",
      "/chat/agent/researcher/thread-1?presentation=compact&settings=alpha",
    );
  });

  it("opens on the tab an address names", async () => {
    withTabs();
    renderControls({ entry: "/chat/agent/researcher/thread-1?settings=beta" });

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Beta body");
  });

  it("is on a read-only transcript too: the gear and the panel's link, and no actions menu to carry an item", async () => {
    withTabs();
    renderControls({ readOnly: true });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "Chat information",
      "Chat settings",
    ]);
    fireEvent.click(within(controls).getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });
    expect(screen.getByRole("link", { name: "Chat settings" })).toBeInTheDocument();
  });
});

// Where there is no room beside the input (a phone, the chat beside tabs, a
// narrow window) the controls fold into one ⋮ above the input's right corner,
// and every control stays reachable from it (Frank, 2026-11-13).
describe("folded into one ⋮", () => {
  function withTabs() {
    state.settingsTabs = [
      { id: "alpha", label: "Alpha", component: () => <p>Alpha body</p>, appliesTo: () => true },
    ];
  }

  async function openFoldedMenu() {
    await openActions();
    return screen.getAllByRole("menuitem").map((item) => item.textContent);
  }

  it("draws one ⋮ on the floating row's surface, with a finger's reach to the sides and down, never up", async () => {
    renderControls({ folded: true, onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(controls).toHaveAttribute("data-chat-controls", "fold");
    const buttons = within(controls).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Chat actions"]);
    expect(buttons[0]).toHaveClass("shell-float", "h-8", "w-8", "text-muted-foreground", "hover:bg-accent");
    expect(buttons[0].querySelector("svg")).toHaveClass("lucide-ellipsis-vertical");
    // Up is where the last reply's footer and its actions trigger stand at the thread's end.
    const reach = buttons[0].querySelector("[data-shell-touch-reach]");
    for (const cls of ["-left-1.5", "-right-1.5", "top-0", "-bottom-2", "[@media(pointer:coarse)]:block"]) {
      expect(reach, cls).toHaveClass(cls);
    }
  });

  it("leads its menu with information, Chat settings and Share, in the strip's order, then Files and the rest", async () => {
    withTabs();
    renderControls({ folded: true, onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const items = await openFoldedMenu();
    expect(items.slice(0, 5)).toEqual(["Chat information", "Chat settings…", "Share…", "Files", "Rename"]);
    expect(items).toEqual(expect.arrayContaining(["Fork", "Pin", "Hide from sidebar", "Move to folder…", "Move to project…"]));
    // The settings item once, at the top, not again after the moves.
    expect(items.filter((item) => item === "Chat settings…")).toHaveLength(1);
  });

  it("opens the information panel on the ⋮ from its item, and gives focus back to the ⋮ when it closes", async () => {
    renderControls({ folded: true });
    await waitForSessionMeta();
    await openActions();

    fireEvent.click(screen.getByRole("menuitem", { name: "Chat information" }));
    const panel = await screen.findByRole("dialog", { name: "Chat information" });
    expect(within(panel).getByRole("heading", { name: "Roadmap review" })).toBeInTheDocument();
    expect(panel).toHaveAttribute("data-side", "top");
    expect(panel).toHaveAttribute("data-align", "end");
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Chat information" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());
  });

  it("opens the share dialog from Share…, and gives focus back to the ⋮ when it closes", async () => {
    renderControls({ folded: true });
    await waitForSessionMeta();
    await openActions();

    fireEvent.click(screen.getByRole("menuitem", { name: "Share…" }));
    const dialog = await screen.findByRole("dialog", { name: "Share" });
    expect(dialog).toHaveTextContent("This chat stays private. Only the files you turn on are shared.");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());
  });

  // Tapping the composer to type while the panel is open closes it; focus must
  // stay where the person put it, not jump back to the ⋮.
  it("leaves focus where the person went when they close the information panel by going elsewhere", async () => {
    renderControls({ folded: true });
    await waitForSessionMeta();
    const elsewhere = document.createElement("textarea");
    elsewhere.setAttribute("aria-label", "Elsewhere");
    document.body.appendChild(elsewhere);
    try {
      await openActions();
      fireEvent.click(screen.getByRole("menuitem", { name: "Chat information" }));
      await screen.findByRole("dialog", { name: "Chat information" });
      await act(async () => {
        fireEvent.pointerDown(elsewhere, { button: 0, ctrlKey: false });
        elsewhere.focus();
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Chat information" })).not.toBeInTheDocument());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(elsewhere).toHaveFocus();
    } finally {
      elsewhere.remove();
    }
  });

  it("keeps the gear's modal mounted, so its item, the panel's link and a ?settings= address all open it", async () => {
    withTabs();
    renderControls({ folded: true, withAddress: true });
    await waitForSessionMeta();

    // The gear is not drawn, but it is there to own the modal.
    expect(document.querySelector("[data-chat-settings-button]")).toHaveClass("hidden");
    await openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Chat settings…" }));
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByLabelText("Address").textContent).toBe("/chat/agent/researcher/thread-1?settings=alpha");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());
  });

  it("opens the modal on the tab an address names, folded too", async () => {
    withTabs();
    renderControls({ folded: true, entry: "/chat/agent/researcher/thread-1?settings=alpha" });

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("Alpha body");
  });

  it("holds only information and Chat settings in a read-only chat, as the strip shows only those", async () => {
    withTabs();
    const onOpenPreview = vi.fn();
    renderControls({ folded: true, readOnly: true, onOpenPreview });
    await waitForSessionMeta();

    expect(await openFoldedMenu()).toEqual(["Chat information", "Chat settings…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Chat information" }));
    await screen.findByRole("dialog", { name: "Chat information" });
    // No rename in a read-only chat; the files are a row of the panel, as in the strip.
    expect(screen.queryByRole("button", { name: "Rename chat" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(onOpenPreview).toHaveBeenCalledTimes(1);
  });

  it("wears the count of share requests waiting, and its Share… says the members and the requests", async () => {
    const base = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "shares.list") {
        return { ok: true, payload: { ok: true, shares: [shareRow({ sessionKey: SESSION_KEY, pendingRequests: 2 })] } };
      }
      if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
      return base ? base(method, params) : { ok: true, payload: {} };
    });
    try {
      renderControls({ folded: true });
      const trigger = await screen.findByRole("button", { name: "Chat actions" });
      await waitFor(() => expect(trigger.querySelector("[data-share-pill-badge]")?.textContent).toBe("2"));
      // The ⋮ keeps its name and says the requests as its description.
      expect(trigger).toHaveAccessibleDescription("2 share requests waiting");
      await openActions();
      const item = screen.getByRole("menuitem", { name: "Share…, sharing, 1 member, 2 requests waiting" });
      expect(item).toHaveTextContent("Share…2");
    } finally {
      resetSharesStoreForTest();
    }
  });
});
