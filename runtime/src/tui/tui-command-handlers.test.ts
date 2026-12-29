import type { Component } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { stripAnsi } from "../terminal/ansi.js";
import type { FilterableSelectList } from "./components/filterable-select-list.js";
import { createCommandHandlers } from "./tui-command-handlers.js";

type LoadHistoryMock = ReturnType<typeof vi.fn> & (() => Promise<void>);
type SetActivityStatusMock = ReturnType<typeof vi.fn> & ((text: string) => void);
type SetSessionMock = ReturnType<typeof vi.fn> & ((key: string) => Promise<void>);

function createHarness(params?: {
  sendChat?: ReturnType<typeof vi.fn>;
  listSessions?: ReturnType<typeof vi.fn>;
  setSession?: SetSessionMock;
  loadHistory?: LoadHistoryMock;
  setActivityStatus?: SetActivityStatusMock;
  isConnected?: boolean;
  activeChatRunId?: string | null;
}) {
  const sendChat = params?.sendChat ?? vi.fn().mockResolvedValue({ runId: "r1" });
  const listSessions = params?.listSessions ?? vi.fn().mockResolvedValue({ sessions: [], total: 0 });
  const setSession = params?.setSession ?? (vi.fn().mockResolvedValue(undefined) as SetSessionMock);
  const openOverlay = vi.fn<(component: Component) => void>();
  const addUser = vi.fn();
  const addSystem = vi.fn();
  const requestRender = vi.fn();
  const noteLocalRunId = vi.fn();
  const noteLocalBtwRunId = vi.fn();
  const loadHistory = params?.loadHistory ?? (vi.fn().mockResolvedValue(undefined) as LoadHistoryMock);
  const setActivityStatus = params?.setActivityStatus ?? (vi.fn() as SetActivityStatusMock);
  const state = {
    currentAgentId: "main",
    currentSessionKey: "agent:main:main",
    activeChatRunId: params?.activeChatRunId ?? null,
    isConnected: params?.isConnected ?? true,
    sessionInfo: {},
  };

  const { handleCommand, openSessionSelector } = createCommandHandlers({
    client: { sendChat, listSessions } as never,
    chatLog: { addUser, addSystem } as never,
    tui: { requestRender } as never,
    opts: {},
    state: state as never,
    deliverDefault: false,
    openOverlay,
    closeOverlay: vi.fn(),
    refreshSessionInfo: vi.fn(),
    loadHistory,
    setSession,
    refreshAgents: vi.fn(),
    abortActive: vi.fn(),
    setActivityStatus,
    formatSessionKey: vi.fn((key: string) => key.replace(/^agent:main:/, "")),
    applySessionInfoFromPatch: vi.fn(),
    noteLocalRunId,
    noteLocalBtwRunId,
    forgetLocalRunId: vi.fn(),
    forgetLocalBtwRunId: vi.fn(),
    requestExit: vi.fn(),
  });

  return {
    handleCommand,
    openSessionSelector,
    openOverlay,
    sendChat,
    listSessions,
    setSession,
    addUser,
    addSystem,
    requestRender,
    loadHistory,
    setActivityStatus,
    noteLocalRunId,
    noteLocalBtwRunId,
    state,
  };
}

describe("tui command handlers", () => {
  it("renders the sending indicator before chat.send resolves", async () => {
    let resolveSend: (value: { runId: string }) => void = () => {
      throw new Error("sendChat promise resolver was not initialized");
    };
    const sendPromise = new Promise<{ runId: string }>((resolve) => {
      resolveSend = (value) => resolve(value);
    });
    const sendChat = vi.fn(() => sendPromise);
    const setActivityStatus = vi.fn();

    const { handleCommand, requestRender } = createHarness({
      sendChat,
      setActivityStatus,
    });

    const pending = handleCommand("/context");
    await Promise.resolve();

    expect(setActivityStatus).toHaveBeenCalledWith("sending");
    const sendingOrder = setActivityStatus.mock.invocationCallOrder[0] ?? 0;
    const renderOrders = requestRender.mock.invocationCallOrder;
    expect(renderOrders.some((order) => order > sendingOrder)).toBe(true);

    resolveSend({ runId: "r1" });
    await pending;
    expect(setActivityStatus).toHaveBeenCalledWith("waiting");
  });

  it("forwards unknown slash commands to the gateway", async () => {
    const { handleCommand, sendChat, addUser, addSystem, requestRender } = createHarness();

    await handleCommand("/context");

    expect(addSystem).not.toHaveBeenCalled();
    expect(addUser).toHaveBeenCalledWith("/context");
    expect(sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        message: "/context",
      }),
    );
    expect(requestRender).toHaveBeenCalled();
  });

  it("sends /btw without hijacking the active main run", async () => {
    const setActivityStatus = vi.fn();
    const { handleCommand, sendChat, addUser, noteLocalRunId, noteLocalBtwRunId, state } = createHarness({
      activeChatRunId: "run-main",
      setActivityStatus,
    });

    await handleCommand("/btw what changed?");

    expect(addUser).not.toHaveBeenCalled();
    expect(noteLocalRunId).not.toHaveBeenCalled();
    expect(noteLocalBtwRunId).toHaveBeenCalledTimes(1);
    expect(state.activeChatRunId).toBe("run-main");
    expect(setActivityStatus).not.toHaveBeenCalledWith("sending");
    expect(setActivityStatus).not.toHaveBeenCalledWith("waiting");
    expect(sendChat).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "/btw what changed?",
      }),
    );
  });

  // There is no `/new` or `/reset` (operator ruling, 2026-09-24): the TUI sends
  // either to the chat as words, and switches or resets nothing.
  it("sends /new and /reset to the chat as words", async () => {
    const loadHistory = vi.fn().mockResolvedValue(undefined);
    const setSessionMock = vi.fn().mockResolvedValue(undefined) as SetSessionMock;
    const { handleCommand, sendChat } = createHarness({
      loadHistory,
      setSession: setSessionMock,
    });

    await handleCommand("/new");
    await handleCommand("/reset");

    expect(setSessionMock).not.toHaveBeenCalled();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(sendChat).toHaveBeenCalledTimes(2);
    expect(sendChat).toHaveBeenNthCalledWith(1, expect.objectContaining({ message: "/new" }));
    expect(sendChat).toHaveBeenNthCalledWith(2, expect.objectContaining({ message: "/reset" }));
  });

  it("reports send failures and marks activity status as error", async () => {
    const setActivityStatus = vi.fn();
    const { handleCommand, addSystem } = createHarness({
      sendChat: vi.fn().mockRejectedValue(new Error("gateway down")),
      setActivityStatus,
    });

    await handleCommand("/context");

    expect(addSystem).toHaveBeenCalledWith("send failed: Error: gateway down");
    expect(setActivityStatus).toHaveBeenLastCalledWith("error");
  });

  it("reports disconnected status and skips gateway send when offline", async () => {
    const { handleCommand, sendChat, addUser, addSystem, setActivityStatus } = createHarness({
      isConnected: false,
    });

    await handleCommand("/context");

    expect(sendChat).not.toHaveBeenCalled();
    expect(addUser).not.toHaveBeenCalled();
    expect(addSystem).toHaveBeenCalledWith("not connected to gateway — message not sent");
    expect(setActivityStatus).toHaveBeenLastCalledWith("disconnected");
  });

  it("strips raw chat-attachments blocks (complete and truncated) from session picker previews, titles, and search text", async () => {
    const fullManifest =
      '<chat-attachments>[{"workspaceId":"ws-1","path":"uploads/report.pdf","fileName":"report.pdf","mimeType":"application/pdf","size":1024}]</chat-attachments>';
    const cutManifest =
      '<chat-attachments>[{"workspaceId":"ws-cut","path":"uploads/budget.csv","fileName":"budget.csv","mimeType":"text/cs';
    const now = Date.now();
    const listSessions = vi.fn().mockResolvedValue({
      total: 4,
      sessions: [
        {
          key: "agent:main:words-and-file",
          derivedTitle: "Budget review",
          updatedAt: now,
          lastMessagePreview: `Please review this\n\n${fullManifest}`,
        },
        {
          key: "agent:main:file-only",
          derivedTitle: fullManifest,
          updatedAt: now,
          lastMessagePreview: fullManifest,
        },
        {
          key: "agent:main:cut-words-and-file",
          derivedTitle: "Cut preview",
          updatedAt: now,
          lastMessagePreview: `Long explanation of the figures here\n\n${cutManifest}`,
        },
        {
          key: "agent:main:cut-file-only",
          derivedTitle: cutManifest,
          updatedAt: now,
          lastMessagePreview: cutManifest,
        },
      ],
    });

    const { openSessionSelector, openOverlay } = createHarness({ listSessions });
    await openSessionSelector();

    expect(openOverlay).toHaveBeenCalledOnce();
    const selector = openOverlay.mock.calls[0]?.[0] as FilterableSelectList;
    const renderedWide = stripAnsi(selector.render(120).join("\n"));
    const renderedNarrow = stripAnsi(selector.render(60).join("\n"));

    for (const rendered of [renderedWide, renderedNarrow]) {
      expect(rendered).not.toContain("<chat-attachments");
      expect(rendered).not.toContain("workspaceId");
      expect(rendered).not.toContain("uploads/report.pdf");
      expect(rendered).not.toContain("uploads/budget.csv");
    }
    expect(renderedWide).toContain("Please review this");
    expect(renderedWide).toContain("Attached file");
    expect(renderedWide).toContain("Long explanation of the figures here");

    // Raw attachment JSON must not match when filtering the list.
    for (const ch of "workspaceId") {
      selector.handleInput(ch);
    }
    expect(selector.getSelectedItem()).toBeNull();
  });
});
