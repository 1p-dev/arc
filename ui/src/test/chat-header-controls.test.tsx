/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { useMemo, useState, type ReactNode } from "react";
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
  teamDisplayOwn: null as null | "show" | "compact" | "hide",
  setTeamDisplayOwn: vi.fn(async (_mode: string | null) => true),
  // The modal's tab list: empty in production until a tab is added, so a test that
  // wants the gear gives it placeholder tabs here.
  settingsTabs: [] as Array<{
    id: string;
    label: string;
    component: () => unknown;
    appliesTo: () => boolean;
  }>,
}));

// Each placeholder tab is a section of one page ("main"), in the one area the modal opens on.
vi.mock("@/components/chat-settings/tabs", () => ({
  get CHAT_SETTINGS_AREAS() {
    if (state.settingsTabs.length === 0) return [];
    const sections = state.settingsTabs.map((tab) => ({ id: tab.id, label: tab.label, pages: [{ ...tab, id: "main" }] }));
    return [{ id: "chat", label: "This chat", description: "", sections }];
  },
  CHAT_SETTINGS_OPENS_ON: "chat",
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
}));

// This chat's own display of its messages between agents, over the one for every chat.
vi.mock("@/hooks/useChatTeamChatDisplay", () => ({
  useChatTeamChatDisplay: () => ({
    own: state.teamDisplayOwn,
    allChats: state.teamDisplayMode,
    mode: state.teamDisplayOwn ?? state.teamDisplayMode,
    harnessChat: false,
    setOwn: state.setTeamDisplayOwn,
  }),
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
  useFeatures: () => null,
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
import {
  ChatControlsDockContext,
  type ChatControlsPlacement,
} from "@/components/assistant-ui/thread/chat-controls-placement";
import { NowContext } from "@/components/assistant-ui/thread/contexts";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import { LIVE_CALL_BADGE_LABEL } from "@/components/chat/LiveCallBadge";
import { publishTelephonyCalls, resetTelephonyCallStoreForTests } from "@/lib/telephony-call-store";
import type { TelephonyCallRecord } from "@/lib/telephony-calls";
import { INBOX_BADGE_FILL } from "@/components/inbox-unified/inbox-badge";
import { resetSharesStoreForTest } from "@/components/sharing/shares-store";
import { shareRow } from "./helpers/sharing-fixtures";

const src = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(src, rel), "utf8");

/** Thread's dock, as ChatControlsDock gives it: where Share and the gear stand, and the strip's target. */
function Docked({ placement, children }: { placement: ChatControlsPlacement; children: ReactNode }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const value = useMemo(() => ({ placement, target }), [placement, target]);
  return (
    <ChatControlsDockContext.Provider value={value}>
      {children}
      <div data-testid="dock-target" ref={setTarget} />
    </ChatControlsDockContext.Provider>
  );
}

/** The top-left pill: the Live call badge, information and the actions ⋮. */
const pill = () => screen.getByTestId("chat-header-controls");
/** The strip beside the input: Share above the gear. */
function strip(): HTMLElement {
  const el = screen.getByTestId("dock-target").querySelector<HTMLElement>("[data-chat-controls-strip]");
  if (!el) throw new Error("no strip");
  return el;
}
const labels = (container: HTMLElement) =>
  within(container).queryAllByRole("button").map((button) => button.getAttribute("aria-label"));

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
  placement = "strip",
}: {
  withLocation?: boolean;
  withAddress?: boolean;
  entry?: string;
  readOnly?: boolean;
  onOpenPreview?: () => void;
  sessionKey?: string;
  flat?: boolean;
  /** Where Thread's dock puts Share and the gear: the strip beside the input, the ⋮'s menu, or no dock (outside a
   *  Thread). */
  placement?: ChatControlsPlacement | "none";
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
        {placement === "none" ? controls : <Docked placement={placement}>{controls}</Docked>}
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
  state.teamDisplayOwn = null;
  state.settingsTabs = [];
  state.setTeamDisplayOwn.mockImplementation(async () => true);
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
    // No Share, and no gear while no tab applies: the strip is not drawn.
    expect(strip()).toHaveClass("hidden");
    expect(labels(strip())).toEqual([]);
    expect(within(controls).getByRole("button", { name: "Chat information" })).toBeInTheDocument();
    expect(within(controls).queryByRole("button", { name: "Chat actions" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    expect(await screen.findByRole("heading", { name: "Roadmap review" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename chat" })).not.toBeInTheDocument();
  });

  it("renders the top-left controls (information, actions) and shows the chat information", async () => {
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
    expect(within(controls).getAllByRole("button")).toHaveLength(2);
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
  it("has no Files button in the bar, only information and actions", async () => {
    renderControls({ onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(within(controls).queryByRole("button", { name: "Open files" })).not.toBeInTheDocument();
    expect(within(controls).queryByTitle("Files")).not.toBeInTheDocument();
    expect(labels(controls)).toEqual(["Chat information", "Chat actions"]);
  });

  // Frank, 2026-11-13: "lets move the info and the 3 dots back to the top left bar". private-repo/1p/plans/ui-shell/
  // B34: the chat's floating controls share the floating row's one surface with the search pill and the corner, as the
  // mock's .chat-controls: an h-8 pill 4px in at the sides, 26px round buttons 4px apart, the corner's 16px glyphs at
  // its 1.75 stroke, opaque, no frost.
  it("floats as the mock's .chat-controls pill on the floating row's surface", async () => {
    renderControls({ onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(controls).toHaveAttribute("data-chat-controls", "strip");
    for (const cls of ["shell-float", "pointer-events-auto", "flex", "items-center", "gap-1", "px-1"]) {
      expect(controls, cls).toHaveClass(cls);
    }
    // ClearType (ruling 4): no translucent fill, no blur, no border ring.
    expect(controls.className).not.toMatch(/backdrop|bg-background\/|\bborder\b|rounded-xl|shadow-sm|\bp-1\b/);

    const buttons = within(controls).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Chat information", "Chat actions"]);
    for (const button of buttons) {
      for (const cls of [
        "relative", "h-[26px]", "w-[26px]", "rounded-full",
        "text-muted-foreground", "hover:bg-accent", "hover:text-foreground", "data-[state=open]:bg-accent",
      ]) {
        expect(button, cls).toHaveClass(cls);
      }
      // The regular squircle edges, like every other button (operator, 2026-10-16).
      expect(button).not.toHaveClass("[corner-shape:round]");
      expect(button).not.toHaveClass("h-9");
      const glyph = button.querySelector("svg");
      expect(glyph).toHaveClass("h-4", "w-4");
      expect(glyph).toHaveAttribute("stroke-width", "1.75");
      // A finger's reach of about 44px tall on a touch screen, and only half
      // the 4px gap sideways, so neighbours never take each other's presses.
      const reach = button.querySelector("[data-shell-touch-reach]");
      expect(reach).toHaveAttribute("aria-hidden", "true");
      for (const cls of ["-top-[9px]", "-bottom-[9px]", "-left-0.5", "-right-0.5", "[@media(pointer:coarse)]:block"]) {
        expect(reach, cls).toHaveClass(cls);
      }
    }
  });

  // Back at the top, the information panel and the menu drop down from their buttons again. Their alignment, from the
  // buttons' left edge, is measured in a browser (chat-controls-strip.spec.ts): jsdom lays nothing out, so Radix's
  // collision handling can flip the alignment of a zero-size popup at the window's edge.
  it("opens the information panel and the menu below their buttons", async () => {
    renderControls();
    await waitForSessionMeta();

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    const panel = await screen.findByRole("dialog", { name: "Chat information" });
    expect(panel).toHaveAttribute("data-side", "bottom");
    fireEvent.keyDown(panel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Chat information" })).not.toBeInTheDocument());

    await openActions();
    expect(screen.getByRole("menu")).toHaveAttribute("data-side", "bottom");
  });

  it("keeps the Sidekick bar's own sizes and order when flat", async () => {
    renderControls({ onOpenPreview: vi.fn(), flat: true });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(controls.className).toBe("pointer-events-auto flex items-center");
    // The bar holds every control, Share first, as it was; nothing goes to a strip.
    expect(labels(controls)).toEqual(["Share", "Chat information", "Chat actions"]);
    expect(screen.getByTestId("dock-target")).toBeEmptyDOMElement();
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

  it("offers no Fork in a coding-harness chat, whose harness keeps its own context, and keeps the other actions", async () => {
    renderControls({ sessionKey: "agent:claude:acp:thread-1" });
    await openActions();

    expect(screen.queryByRole("menuitem", { name: "Fork" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Rename" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Hide from sidebar" })).toBeInTheDocument();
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

    expect(screen.queryByText("Team messages, this chat")).not.toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio")).not.toBeInTheDocument();
  });

  // The menu acts on the chat it is opened from, as its other items do; every
  // chat's value is in Chat settings › All chats › Display.
  it("sets this chat's own display, following All chats until it has one", async () => {
    state.teamMessagesOffered = true;
    state.teamDisplayMode = "compact";
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.getByText("Team messages, this chat")).toBeInTheDocument();
    expect(screen.getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "Use All chats setting (Compact)",
      "Show",
      "Compact",
      "Hide",
    ]);
    expect(screen.getByRole("menuitemradio", { name: "Use All chats setting (Compact)" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("menuitemradio", { name: "Compact" })).toHaveAttribute("aria-checked", "false");

    fireEvent.click(screen.getByRole("menuitemradio", { name: "Hide" }));
    await waitFor(() => expect(state.setTeamDisplayOwn).toHaveBeenCalledWith("hide"));
  });

  it("ticks the chat's own mode, and Use All chats setting gives it up", async () => {
    state.teamMessagesOffered = true;
    state.teamDisplayMode = "hide";
    state.teamDisplayOwn = "show";
    renderControls();
    await waitForSessionMeta();
    await openActions();

    expect(screen.getByRole("menuitemradio", { name: "Show" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Use All chats setting (Hide)" }));
    await waitFor(() => expect(state.setTeamDisplayOwn).toHaveBeenCalledWith(null));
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
// conversation's top left, first in the controls' pill as it always stood, and
// the Sidekick bar keeps it first in its row.
describe("ChatHeaderControls live telephone call badge", () => {
  const LIVE: TelephonyCallRecord = { callId: "call-1", direction: "inbound", provider: "vapi", ended: false };

  // Unmount before the reset notifies, so no subscriber updates outside act.
  afterEach(() => {
    cleanup();
    resetTelephonyCallStoreForTests();
  });

  it("leads the top-left pill with the pulsing badge and its label while a telephone call is live on this chat", async () => {
    publishTelephonyCalls(SESSION_KEY, { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    renderControls();
    await waitForSessionMeta();
    const badge = pill().querySelector("[data-live-call-badge]");
    expect(badge).not.toBeNull();
    expect(pill().firstElementChild).toBe(badge);
    expect(badge).toHaveClass("pl-2", "pr-1.5");
    expect(badge).toHaveTextContent("Live call");
    expect(badge).toHaveTextContent(LIVE_CALL_BADGE_LABEL.toLowerCase());
    expect(badge?.querySelector(".live-call-pulse")).not.toBeNull();
    expect(strip().querySelector("[data-live-call-badge]")).toBeNull();
  });

  it("shows no badge once the call has ended, or for a call on another chat", async () => {
    publishTelephonyCalls(SESSION_KEY, {
      calls: new Map([[LIVE.callId, { ...LIVE, ended: true }]]),
      live: null,
    });
    publishTelephonyCalls("agent:researcher:other", { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    renderControls();
    await waitForSessionMeta();
    expect(document.querySelector("[data-live-call-badge]")).toBeNull();
  });

  it("leads the Sidekick bar's row too", async () => {
    publishTelephonyCalls(SESSION_KEY, { calls: new Map([[LIVE.callId, LIVE]]), live: LIVE });
    renderControls({ flat: true });
    await waitForSessionMeta();
    expect(pill().firstElementChild).toHaveAttribute("data-live-call-badge");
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
    fireEvent.click(within(strip()).getByRole("button", { name: "Share" }));
  }

  it("the strip's Share button opens the share dialog with its two choices", async () => {
    renderControls();
    await waitForSessionMeta();
    openShareFromPill();
    const dialog = await screen.findByRole("dialog", { name: "Share" });
    expect(dialog).toHaveTextContent("Share a read-only copy");
    expect(dialog).toHaveTextContent("Work with other agents");
  });

  // The dialog has no Radix trigger, so without a place to go back to, focus fell to the page when it closed.
  it("gives focus back to the strip's Share button when its dialog closes", async () => {
    renderControls();
    await waitForSessionMeta();
    const share = within(strip()).getByRole("button", { name: "Share" });
    share.focus();
    fireEvent.click(share);
    const dialog = await screen.findByRole("dialog", { name: "Share" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share" })).not.toBeInTheDocument());
    await waitFor(() => expect(within(strip()).getByRole("button", { name: "Share" })).toHaveFocus());
  });

  // Where the strip stands its Share button is the one way in: the actions menu
  // carries no Share… of its own, nor the old Invite to this chat, in any chat.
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

  it("the Share button is always in the strip, the phone's box-and-arrow glyph, plain until the chat shares", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, state: "ended" })]);
    renderControls();
    await waitForSessionMeta();
    await waitFor(() => expect(state.gateway.request.mock.calls.some(([m]) => m === "shares.list")).toBe(true));
    expect(within(pill()).queryByRole("button", { name: "Share" })).toBeNull();
    expect(labels(strip())).toEqual(["Share"]);
    const share = within(strip()).getByRole("button", { name: "Share" });
    expect(share).toHaveAttribute("data-share-pill");
    expect(share).not.toHaveAttribute("data-share-pill-sharing");
    expect(share).toHaveAttribute("title", "Share");
    expect(share).not.toHaveClass("bg-destructive");
    expect(share).toHaveClass("text-muted-foreground");
    expect(share.querySelector("svg")).toHaveClass("lucide-share");
    expect(share.querySelector("svg")).not.toHaveClass("lucide-share-2");
    expect(share.querySelector("[data-share-pill-badge]")).toBeNull();
    fireEvent.click(share);
    expect(await screen.findByRole("dialog", { name: "Share" })).toBeInTheDocument();
  });

  // Frank, 2026-11-13: "when share is on the share button should be red (like alerts)". The alerts' red is the bell's:
  // its count of what needs attention wears --destructive with its white digits (OperatorInbox).
  it("turns the alerts' red while the chat shares, solid with the white glyph, and its name says sharing is on", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY })]);
    renderControls();
    const share = await waitFor(() => {
      const found = strip().querySelector<HTMLElement>("[data-share-pill][data-share-pill-sharing]");
      expect(found).not.toBeNull();
      return found as HTMLElement;
    });
    expect(share).toHaveClass("bg-destructive", "text-destructive-foreground", "hover:bg-destructive/90", "hover:text-destructive-foreground");
    // The strip's muted tone and hover give way to it; the size stays the strip's.
    expect(share).not.toHaveClass("text-muted-foreground");
    expect(share).not.toHaveClass("hover:bg-accent");
    expect(share).toHaveClass("h-8", "w-8", "rounded-full");
    expect(share.querySelector("svg")).not.toHaveClass("text-[hsl(var(--share))]");
    expect(share).toHaveAccessibleName("Sharing is on, 1 member");
    expect(share).toHaveAttribute("title", "Sharing is on");
    // The same red as the corner's Inbox badge.
    expect(INBOX_BADGE_FILL.unread).toBe("bg-destructive text-destructive-foreground");
    // No count without requests, and no mark on the ⋮, since Share is in view.
    expect(share.querySelector("[data-share-pill-badge]")).toBeNull();
    expect(screen.getByRole("button", { name: "Chat actions" }).querySelector("[data-share-menu-mark], [data-share-pill-badge]")).toBeNull();
  });

  it("the icon wears the waiting count in the bell's red, ringed off the red button, caps it at 99+, and names members and requests", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, pendingRequests: 150 })]);
    renderControls();
    const share = await waitFor(() => {
      const found = document.querySelector<HTMLElement>("[data-share-pill]");
      expect(found?.querySelector("[data-share-pill-badge]")).not.toBeNull();
      return found as HTMLElement;
    });
    const badge = share.querySelector("[data-share-pill-badge]");
    expect(badge?.textContent).toBe("99+");
    expect(badge).toHaveClass("bg-destructive", "text-destructive-foreground", "h-4", "min-w-4", "text-[10px]", "ring-2", "ring-card");
    expect(share.getAttribute("aria-label")).toBe("Sharing is on, 1 member, 99+ requests waiting");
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
    expect(screen.queryByRole("button", { name: "Chat settings" })).not.toBeInTheDocument();
    fireEvent.click(within(controls).getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });
    expect(screen.queryByRole("link", { name: "Chat settings" })).not.toBeInTheDocument();
    await openActions();
    expect(screen.queryByRole("menuitem", { name: "Chat settings…" })).not.toBeInTheDocument();
  });

  // Frank, 2026-11-13: "leave this new control just for share and settings". One column beside the input, Share
  // above the gear, two buttons of one size (dev-skills/ui-design: buttons in one row share one size) on the floating
  // row's surface (B34), the shell's 32px round icon buttons touching, the corner's 16px glyphs at its 1.75 stroke.
  it("stands Share above the gear in the strip beside the input, one column of the shell's 32px round buttons", async () => {
    withTabs();
    renderControls();
    await waitForSessionMeta();

    // Not in the top-left pill.
    expect(labels(pill())).toEqual(["Chat information", "Chat actions"]);
    const column = strip();
    expect(column).toHaveAttribute("role", "group");
    expect(column).toHaveAccessibleName("Share and chat settings");
    for (const cls of ["shell-float", "pointer-events-auto", "flex", "flex-col", "w-8", "h-auto"]) {
      expect(column, cls).toHaveClass(cls);
    }
    expect(column).not.toHaveClass("hidden");
    // ClearType (ruling 4): no translucent fill, no blur, no border ring; no gap, so the column is the buttons.
    expect(column.className).not.toMatch(/backdrop|bg-background\/|\bborder\b|rounded-xl|shadow-sm|\bp[xy]?-|\bgap-/);

    const buttons = within(column).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual(["Share", "Chat settings"]);
    const gear = buttons[1];
    expect(gear).toHaveAttribute("title", "Chat settings");
    expect(gear.querySelector("svg")).toHaveClass("lucide-settings");
    for (const button of buttons) {
      // One size for both: 32px, and no other size of their own.
      const sizes = button.className.split(/\s+/).filter((name) => /^(h|w|size)-/.test(name));
      expect(sizes.sort(), button.getAttribute("aria-label") ?? "").toEqual(["h-8", "w-8"]);
      for (const cls of [
        "relative", "rounded-full", "text-muted-foreground", "hover:bg-accent", "hover:text-foreground",
      ]) {
        expect(button, cls).toHaveClass(cls);
      }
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
    expect(screen.getByLabelText("Address").textContent).toBe("/chat/agent/researcher/thread-1?settings=alpha/main");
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
    expect(link).toHaveAttribute("href", "/chat/agent/researcher/thread-1?settings=alpha/main");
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
      "/chat/agent/researcher/thread-1?presentation=compact&settings=alpha/main",
    );
  });

  it("opens on the tab an address names", async () => {
    withTabs();
    renderControls({ entry: "/chat/agent/researcher/thread-1?settings=beta" });

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Beta body");
  });

  it("is on a read-only transcript too: the gear alone in the strip beside its note, the panel's link, and no actions menu", async () => {
    withTabs();
    renderControls({ readOnly: true });
    await waitForSessionMeta();

    const controls = screen.getByTestId("chat-header-controls");
    expect(labels(controls)).toEqual(["Chat information"]);
    expect(labels(strip())).toEqual(["Chat settings"]);
    expect(strip()).not.toHaveClass("hidden");
    // The gear alone is no group of controls.
    expect(strip()).not.toHaveAttribute("role");
    expect(strip()).not.toHaveAttribute("aria-label");
    fireEvent.click(within(controls).getByRole("button", { name: "Chat information" }));
    await screen.findByRole("heading", { name: "Roadmap review" });
    expect(screen.getByRole("link", { name: "Chat settings" })).toBeInTheDocument();
  });
});

// Where there is no room beside the input (a phone, the chat beside tabs, a narrow window) Share and the gear are the
// top-left ⋮'s first items, and the ⋮ wears Share's red mark while the chat shares (Frank, 2026-11-13).
describe("where there is no room for the strip", () => {
  function withTabs() {
    state.settingsTabs = [
      { id: "alpha", label: "Alpha", component: () => <p>Alpha body</p>, appliesTo: () => true },
    ];
  }

  function answerShares(rows: Array<Record<string, unknown>>) {
    const base = state.gateway.request.getMockImplementation();
    state.gateway.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "shares.list") return { ok: true, payload: { ok: true, shares: rows } };
      if (method === "shares.requests.list") return { ok: true, payload: { ok: true, requests: [] } };
      return base ? base(method, params) : { ok: true, payload: {} };
    });
  }

  afterEach(() => {
    cleanup();
    resetSharesStoreForTest();
  });

  async function menuItems() {
    await openActions();
    return screen.getAllByRole("menuitem").map((item) => item.textContent);
  }

  it("keeps information and the ⋮ in the top-left pill, as they are everywhere, and draws no strip", async () => {
    withTabs();
    renderControls({ placement: "menu", onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    expect(pill()).toHaveAttribute("data-chat-controls", "menu");
    expect(labels(pill())).toEqual(["Chat information", "Chat actions"]);
    for (const button of within(pill()).getAllByRole("button")) expect(button).toHaveClass("h-[26px]", "w-[26px]");
    // The strip is not drawn, and Share is not in it.
    expect(strip()).toHaveClass("hidden");
    expect(within(strip()).queryByRole("button", { name: "Share" })).toBeNull();
  });

  it("leads the ⋮'s menu with Share… and Chat settings…, in the strip's order, then Files and the rest", async () => {
    withTabs();
    renderControls({ placement: "menu", onOpenPreview: vi.fn() });
    await waitForSessionMeta();

    const items = await menuItems();
    expect(items.slice(0, 4)).toEqual(["Share…", "Chat settings…", "Files", "Rename"]);
    expect(items).toEqual(expect.arrayContaining(["Fork", "Pin", "Hide from sidebar", "Move to folder…", "Move to project…"]));
    // The settings item once, at the top, not again after the moves.
    expect(items.filter((item) => item === "Chat settings…")).toHaveLength(1);
    // The menu still drops down from the ⋮.
    expect(screen.getByRole("menu")).toHaveAttribute("data-side", "bottom");
  });

  it("opens the share dialog from Share…, and gives focus back to the ⋮ when it closes", async () => {
    renderControls({ placement: "menu" });
    await waitForSessionMeta();
    await openActions();

    fireEvent.click(screen.getByRole("menuitem", { name: "Share…" }));
    const dialog = await screen.findByRole("dialog", { name: "Share" });
    expect(dialog).toHaveTextContent("Share a read-only copy");
    expect(dialog).toHaveTextContent("Work with other agents");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());
  });

  it("keeps the gear's modal mounted, so its item, the panel's link and a ?settings= address all open it", async () => {
    withTabs();
    renderControls({ placement: "menu", withAddress: true });
    await waitForSessionMeta();

    // The gear is not drawn, but it is there to own the modal.
    expect(document.querySelector("[data-chat-settings-button]")).toHaveClass("hidden");
    await openActions();
    fireEvent.click(screen.getByRole("menuitem", { name: "Chat settings…" }));
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
    expect(screen.getByLabelText("Address").textContent).toBe("/chat/agent/researcher/thread-1?settings=alpha/main");
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "Chat actions" })).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    fireEvent.click(await screen.findByRole("link", { name: "Chat settings" }));
    expect(await screen.findByRole("dialog", { name: "Chat settings" })).toBeInTheDocument();
  });

  it("opens the modal on the tab an address names here too", async () => {
    withTabs();
    renderControls({ placement: "menu", entry: "/chat/agent/researcher/thread-1?settings=alpha" });

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("Alpha body");
  });

  // Outside a Thread (no dock at all) there is no strip either: the same menu, and the gear kept in the pill, unseen.
  it("puts Share and the gear in the ⋮ outside a Thread, the gear mounted unseen in the pill", async () => {
    withTabs();
    renderControls({ placement: "none" });
    await waitForSessionMeta();

    expect(pill()).toHaveAttribute("data-chat-controls", "menu");
    expect(pill().querySelector("[data-chat-settings-button]")).toHaveClass("hidden");
    expect(document.querySelector("[data-chat-controls-strip]")).toBeNull();
    expect((await menuItems()).slice(0, 2)).toEqual(["Share…", "Chat settings…"]);
  });

  it("holds only Chat settings… in a read-only chat's ⋮, and has no ⋮ there when no tab applies", async () => {
    withTabs();
    const onOpenPreview = vi.fn();
    renderControls({ placement: "menu", readOnly: true, onOpenPreview });
    await waitForSessionMeta();

    expect(labels(pill())).toEqual(["Chat information", "Chat actions"]);
    expect(await menuItems()).toEqual(["Chat settings…"]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    // The files are still a row of the information panel; no rename in a read-only chat.
    fireEvent.click(screen.getByRole("button", { name: "Chat information" }));
    await screen.findByRole("dialog", { name: "Chat information" });
    expect(screen.queryByRole("button", { name: "Rename chat" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(onOpenPreview).toHaveBeenCalledTimes(1);

    cleanup();
    state.settingsTabs = [];
    renderControls({ placement: "menu", readOnly: true });
    await waitForSessionMeta();
    expect(labels(pill())).toEqual(["Chat information"]);
  });

  it("puts no mark on the ⋮ while the chat does not share", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, state: "ended" })]);
    renderControls({ placement: "menu" });
    await waitForSessionMeta();
    await waitFor(() => expect(state.gateway.request.mock.calls.some(([m]) => m === "shares.list")).toBe(true));
    const trigger = screen.getByRole("button", { name: "Chat actions" });
    expect(trigger.querySelector("[data-share-menu-mark], [data-share-pill-badge]")).toBeNull();
    expect(trigger).toHaveAccessibleDescription("");
    // The description it names is there, and empty: never an id that names nothing.
    const described = document.getElementById(trigger.getAttribute("aria-describedby") ?? "");
    expect(described).not.toBeNull();
    expect(described?.textContent).toBe("");
  });

  it("wears a red dot on the ⋮ while the chat shares, says so, and draws Share… in the alerts' red", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY })]);
    renderControls({ placement: "menu" });
    const trigger = await screen.findByRole("button", { name: "Chat actions" });
    await waitFor(() => expect(trigger.querySelector("[data-share-menu-mark]")).not.toBeNull());
    const mark = trigger.querySelector("[data-share-menu-mark]");
    expect(mark).toHaveAttribute("aria-hidden");
    expect(mark).toHaveClass("absolute", "right-0", "top-0", "h-2", "w-2", "rounded-full", "bg-destructive");
    // The ⋮ keeps its name and says that the chat shares as its description.
    expect(trigger).toHaveAccessibleName("Chat actions");
    expect(trigger).toHaveAccessibleDescription("Sharing is on");
    await openActions();
    const item = screen.getByRole("menuitem", { name: "Share…, sharing is on, 1 member" });
    expect(item.querySelector("svg")).toHaveClass("text-destructive");
  });

  it("wears the count of share requests waiting on the ⋮ instead, and its Share… says the members and the requests", async () => {
    answerShares([shareRow({ sessionKey: SESSION_KEY, pendingRequests: 2 })]);
    renderControls({ placement: "menu" });
    const trigger = await screen.findByRole("button", { name: "Chat actions" });
    await waitFor(() => expect(trigger.querySelector("[data-share-pill-badge]")?.textContent).toBe("2"));
    expect(trigger.querySelector("[data-share-pill-badge]")).toHaveClass("bg-destructive", "text-destructive-foreground");
    expect(trigger.querySelector("[data-share-menu-mark]")).toBeNull();
    expect(trigger).toHaveAccessibleDescription("Sharing is on, 2 share requests waiting");
    await openActions();
    const item = screen.getByRole("menuitem", { name: "Share…, sharing is on, 1 member, 2 requests waiting" });
    expect(item).toHaveTextContent("Share…2");
  });
});
