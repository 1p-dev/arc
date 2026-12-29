/** @vitest-environment jsdom */

// How the page knows a chat is a SHARED one (another instance started it with a
// local agent), and what it does with the knowledge.
//
// The provider is the one place that decides it, the way it decides that a
// chat's agent is remote: from the session key's shape, which only the runtime
// mints (`agent:<id>:a2a:<16 hex>`), and the roster saying the key's agent runs
// HERE. What hangs on the answer is pinned through the real provider: the hook
// is told (`hostedChat`), so the owner's messages take the owner's door; the
// rows reach the thread untouched, because a team chat marks nothing; and the
// thread's view names the chat's agent, the other side by what THIS instance
// calls the connection, whether the roster says the agent is sandboxed, and the
// runtime's refusal once the hook reports one for THIS chat.
//
// Mocks follow `agent-runtime-read-only.test.tsx`.

import type { ReactNode } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    request: vi.fn(),
    onStatus: vi.fn(() => () => {}),
    on: vi.fn(() => () => {}),
  },
  roster: [] as Array<Record<string, unknown>>,
  messages: [] as Array<Record<string, unknown>>,
  chatSyncOptions: null as null | Record<string, unknown>,
  converted: null as null | Array<Record<string, unknown>>,
}));

vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: () => ({ thread: { composer: { addAttachment: vi.fn(), setText: vi.fn() } } }),
}));

vi.mock("@/contexts/SessionContext", () => ({
  parseAgentIdFromKey: (key: string) => key.split(":")[1] ?? null,
  useSession: () => ({ setChatActive: vi.fn() }),
}));

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/hooks/useAgentUsage", () => ({ recordAgentUsage: vi.fn() }));
vi.mock("@/contexts/VoiceSendContext", () => ({
  VoiceSendProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useChatSync", () => ({
  useChatSync: (_key: string, options: Record<string, unknown>) => {
    state.chatSyncOptions = options;
    return {
      messages: state.messages,
      queuedMessages: [],
      queuedCount: 0,
      isRunning: false,
      isLoadingHistory: false,
      initialHistoryReady: true,
      isQueuePaused: false,
      modelOverride: null,
      sessionThinkingLevel: null,
      sessionThinkingLevelIsOverride: null,
      sessionFastMode: null,
      sessionModelFallback: null,
      a2aRepliesAllowedUntil: null,
      hasMoreOlder: false,
      loadOlder: vi.fn().mockResolvedValue(false),
      sendMessage: vi.fn(),
      enqueueSessionSettingsChange: vi.fn(),
      removeQueuedMessage: vi.fn(),
      updateQueuedMessage: vi.fn(),
      moveQueuedMessage: vi.fn(),
      clearQueuedMessages: vi.fn(),
      editingQueuedId: null,
      startEditingQueued: vi.fn(),
      stopEditingQueued: vi.fn(),
      pauseQueue: vi.fn(),
      resumeQueue: vi.fn(),
      cancelRun: vi.fn(),
    };
  },
}));

vi.mock("@/lib/message-converter", () => ({
  convertToThreadMessages: (messages: Array<Record<string, unknown>>) => {
    state.converted = messages;
    return [];
  },
}));

vi.mock("@/lib/voice-media-store", () => ({ getVoiceMediaStore: () => ({ open: async () => undefined }) }));
vi.mock("@/lib/chat-attachment-adapter", () => ({ ChatAttachmentAdapter: class {} }));

vi.mock("@/contexts/ChatModelContext", async () =>
  (await import("@/test/helpers/chat-model-context")).chatModelContextMock(),
);

vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock("@/hooks/useWakeLock", () => ({ useWakeLock: () => undefined }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/hooks/useSurfacePresence", () => ({ useSurfacePresence: () => undefined }));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({ enabled: false, allProjects: false, scopeProjectId: undefined }),
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => state.roster }));
vi.mock("@/monitors/projects", () => ({ DEFAULT_PROJECT_ID: "default", stampSessionProject: vi.fn() }));

import { AgentRuntimeProvider } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useHostedChat } from "@/components/chat/hosted-chat-context";

const HOSTED_KEY = "agent:wanda:a2a:6b1f0c2d9e8a7b3c";

const LOCAL_ROSTER = [{ id: "wanda", isDefault: true, name: "Wanda" }];

const peersRow = {
  role: "user",
  content: "Could you look at the numbers?",
  remotePeer: { author: { kind: "human", displayName: "Operator", peerId: "peer-1" } },
};
const agentsAnswer = { role: "assistant", content: "Yes. Send them over." };
const ownersRow = { role: "user", content: "what did they send you?" };
const answerToOwner = { role: "assistant", content: "Nothing yet." };

function ViewProbe() {
  const hosted = useHostedChat();
  return (
    <output data-testid="hosted-view">
      {hosted
        ? [
            hosted.agentName,
            hosted.otherSideName,
            [...hosted.connectionLabels.entries()].join(";"),
            hosted.agentSandboxed ? "sandboxed" : "not sandboxed",
            hosted.ownerRefusal ?? "no refusal",
          ].join("|")
        : "not shared"}
    </output>
  );
}

function mount(sessionKey: string, agentName = "wanda") {
  return render(
    <AgentRuntimeProvider agentName={agentName} sessionKey={sessionKey}>
      <ViewProbe />
    </AgentRuntimeProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  state.roster = LOCAL_ROSTER;
  state.messages = [peersRow, agentsAnswer, ownersRow, answerToOwner];
  state.chatSyncOptions = null;
  state.converted = null;
  state.gateway.request.mockImplementation(async (method: string) =>
    method === "a2a.peer.list"
      ? {
          ok: true,
          payload: {
            peers: [
              { peerId: "self", keyId: "aaaaaaaaaaaa", isSelf: true, label: "This one", createdAtMs: 1 },
              { peerId: "peer-1", keyId: "bbbbbbbbbbbb", isSelf: false, label: "Acme Ltd", createdAtMs: 2 },
              { peerId: "peer-2", keyId: "1a2b3c4d5e6f", isSelf: false, createdAtMs: 3 },
            ],
            grants: [],
          },
        }
      : { ok: true, payload: {} },
  );
});

afterEach(() => cleanup());

const SANDBOXED_SENTENCE = "This conversation's agent is sandboxed. Your message was not sent.";

function reportRefusal(sessionKey: string) {
  const report = state.chatSyncOptions?.onHostedOwnerRefused as
    | ((refusal: { sessionKey: string; sentence: string }) => void)
    | undefined;
  expect(report).toBeTypeOf("function");
  act(() => report?.({ sessionKey, sentence: SANDBOXED_SENTENCE }));
}

describe("a shared chat, as the provider knows it", () => {
  it("tells the hook, leaves the rows alone, and names the agent and the other side by the connection's label", async () => {
    mount(HOSTED_KEY);

    expect(state.chatSyncOptions).toMatchObject({ hostedChat: true, remoteAgent: false });
    // A team chat marks nothing: the very rows the hook gave, by reference.
    expect(state.converted).toEqual(state.messages);
    expect(state.converted?.every((row, index) => row === state.messages[index])).toBe(true);
    // The other side is the peer the chat's rows came from, by what this
    // instance calls it. Then each connection: a given label, else its host,
    // else "Another installation", never a key. Never this instance itself.
    await waitFor(() =>
      expect(screen.getByTestId("hosted-view")).toHaveTextContent(
        "Wanda|Acme Ltd|peer-1,Acme Ltd;peer-2,Another installation|not sandboxed|no refusal",
      ),
    );
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "a2a.peer.list")).toHaveLength(1);
    // Who each speaker is, as a contact: one read when the chat opens, for this chat.
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "session.participants.get")).toEqual([
      ["session.participants.get", { sessionKey: HOSTED_KEY }],
    ]);
  });

  it("names the other side generically until a label is known, and when the peer is not in the list", async () => {
    state.messages = [
      { ...peersRow, remotePeer: { author: { kind: "human", displayName: "Robin", peerId: "peer-gone" } } },
    ];
    mount(HOSTED_KEY);
    await waitFor(() => expect(screen.getByTestId("hosted-view")).toHaveTextContent("peer-1,Acme Ltd"));
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("Wanda|Another installation|");
    cleanup();
    // No row from the other side among the loaded ones.
    state.messages = [ownersRow, answerToOwner];
    mount(HOSTED_KEY);
    await waitFor(() => expect(screen.getByTestId("hosted-view")).toHaveTextContent("peer-1,Acme Ltd"));
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("Wanda|Another installation|");
  });

  it("takes the sandboxed fact from the roster", () => {
    state.roster = [{ id: "wanda", isDefault: true, name: "Wanda", sandbox: true }];
    mount(HOSTED_KEY);
    expect(state.chatSyncOptions).toMatchObject({ hostedChat: true });
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("|sandboxed|no refusal");
  });

  it("shows the runtime's refusal for THIS chat, and never one reported for another", () => {
    mount(HOSTED_KEY);
    reportRefusal("agent:wanda:a2a:0000000000000000");
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("|no refusal");
    reportRefusal(HOSTED_KEY);
    expect(screen.getByTestId("hosted-view")).toHaveTextContent(`|${SANDBOXED_SENTENCE}`);
  });

  it("is not one when the key's agent runs on another installation, whatever the key looks like", () => {
    state.roster = [{ id: "wanda", name: "Wanda", executionKind: "a2a" }];
    mount(HOSTED_KEY);
    expect(state.chatSyncOptions).toMatchObject({ hostedChat: false, remoteAgent: true });
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("not shared");
  });

  it("gives the hook the default agent's workspace for recordings when the chat's agent runs on another installation", () => {
    state.roster = [
      { id: "wanda", name: "Wanda", executionKind: "a2a" },
      { id: "home", name: "Home", isDefault: true, executionKind: "embedded" },
    ];
    mount("agent:wanda:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d");
    expect(state.chatSyncOptions).toMatchObject({ agentId: "wanda", uploadAgentId: "home" });
    cleanup();

    state.roster = LOCAL_ROSTER;
    mount("agent:wanda:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d");
    expect(state.chatSyncOptions).toMatchObject({ agentId: "wanda", uploadAgentId: "wanda" });
  });

  it("CONTROL: an ordinary chat is untouched: not told, the same rows, no view, no peer list read", () => {
    // Only the operator and the agent have spoken, which is every ordinary chat
    // until something else writes into it.
    state.messages = [ownersRow, answerToOwner];
    mount("agent:wanda:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d");
    expect(state.chatSyncOptions).toMatchObject({ hostedChat: false, remoteAgent: false });
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("not shared");
    expect(state.converted).toEqual(state.messages);
    expect(state.converted?.every((row, index) => row === state.messages[index])).toBe(true);
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "a2a.peer.list")).toHaveLength(0);
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "session.participants.get")).toHaveLength(0);
  });

  it("reads an ordinary chat's participants once somebody who is not the operator speaks, and nothing else", async () => {
    // A coding harness over MCP writing into the operator's own chat
    // (private-repo/1p/plans/easy-mcp/PLAN.md): its rows arrive as a peer's do, and the
    // chat reads who it is so the card can draw it by its contact. The chat is
    // still not a shared one: no view, no peer list.
    state.messages = [
      ownersRow,
      { ...peersRow, remotePeer: { author: { kind: "agent", displayName: "Claude Code", peerId: "mcp:ak_laptop" } } },
      answerToOwner,
    ];
    mount("agent:wanda:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d");
    await waitFor(() =>
      expect(
        state.gateway.request.mock.calls.filter(([method]) => method === "session.participants.get"),
      ).toHaveLength(1),
    );
    expect(screen.getByTestId("hosted-view")).toHaveTextContent("not shared");
    expect(state.gateway.request.mock.calls.filter(([method]) => method === "a2a.peer.list")).toHaveLength(0);
  });
});
