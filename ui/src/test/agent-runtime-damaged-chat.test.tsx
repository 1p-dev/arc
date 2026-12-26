/** @vitest-environment jsdom */

/**
 * A message refused because the chat's stored settings are damaged, through the real provider and the real chat sync:
 * its text and its files go back in the message box, nothing is said twice, and the thread is told to show the card.
 */

import type { ReactNode } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type OutgoingMessage = {
  content: Array<{ type: "text"; text: string }>;
  attachments?: Array<{ file: File; name: string; contentType: string }>;
};

const KEY = "agent:shop-coder:aa:chat-1";

const mocks = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    error: null,
    httpBaseUrl: "mock://gateway",
    snapshot: null,
    serverInfo: null,
    features: { methods: ["chat.history.page"], events: [] },
    request: vi.fn(),
    signedUrl: async (url: string) => url,
    on: () => () => {},
    onStatus: () => () => {},
  },
  runtime: null as null | { onNew: (message: OutgoingMessage) => Promise<void> },
  composerText: "",
  setText: vi.fn(),
  addAttachment: vi.fn(),
  uploadChatAttachment: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: ReactNode }) => children,
  useExternalStoreRuntime: (adapter: { onNew: (message: OutgoingMessage) => Promise<void> }) => {
    mocks.runtime = adapter;
    return {
      thread: {
        composer: {
          getState: () => ({ text: mocks.composerText }),
          setText: mocks.setText,
          addAttachment: mocks.addAttachment,
        },
      },
    };
  },
}));
vi.mock("@/gateway/store", async () => {
  const { createContext } = await import("react");
  return { GatewayContext: createContext(mocks.gateway) };
});
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useAgents: () => [],
  useFeatures: () => mocks.gateway.features,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [] }));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ setChatActive: vi.fn() }),
  parseAgentIdFromKey: () => "shop-coder",
}));
vi.mock("@/contexts/ProjectContext", () => {
  const project = { enabled: false, allProjects: false, scopeProjectId: undefined };
  return { useProject: () => project, useProjectOptional: () => project };
});
vi.mock("@/contexts/PresentationContext", () => ({
  usePresentation: () => ({ compact: false, surface: "webchat", env: null }),
  isSidekickPresentation: () => false,
}));
vi.mock("@/hooks/useSurfacePresence", () => ({
  useSurfacePresence: () => {},
  useSidekickFrontTab: () => undefined,
}));
vi.mock("@/hooks/useRemoteReplyWaiting", () => ({ useRemoteReplyWaiting: () => null }));
vi.mock("@/hooks/useHostedChatView", () => ({
  useHostedChatView: () => ({ hosted: false, speakers: [], viewerRole: "owner" }),
}));
vi.mock("@/hooks/useSessionSpeakers", () => ({ useSessionSpeakers: () => ({ speakers: [] }) }));
vi.mock("@/lib/chat-attachment-store", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/chat-attachment-store")>()),
  uploadChatAttachment: mocks.uploadChatAttachment,
}));
vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({ children }: { children: ReactNode }) => children,
}));

import { AgentRuntimeProvider, useChatHistoryState } from "@/components/assistant-ui/AgentRuntimeProvider";
import { ChatModelProvider } from "@/contexts/ChatModelContext";

let history: ReturnType<typeof useChatHistoryState>;
function Probe() {
  history = useChatHistoryState();
  return null;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.composerText = "";
  mocks.uploadChatAttachment.mockResolvedValue({
    workspaceId: "ws-shop",
    path: "attachments/2026/dec/24/costs.csv",
    fileName: "costs.csv",
    mimeType: "text/csv",
    size: 3,
  });
  mocks.gateway.request.mockImplementation(async (method: string) => {
    if (method === "agent") {
      return {
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "Arc can't read this chat's settings, so it didn't run. Start a new chat to carry on.",
          details: { reason: "chat_settings_damaged", replaceable: true },
        },
      };
    }
    if (method === "chat.history.page") {
      return {
        ok: true,
        payload: {
          sessionId: "s1",
          messages: [],
          hasMore: false,
          oldestSeq: null,
          latestSeq: 0,
          totalCount: 0,
          lineage: "l1",
          throughSeq: 0,
          rev: "[]",
        },
      };
    }
    if (method === "chat.activity") {
      return { ok: true, payload: { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } } };
    }
    return { ok: true, payload: {} };
  });
});
afterEach(cleanup);

describe("a message to a chat whose settings are damaged", () => {
  it("goes back in the message box with its files, and the card is the only thing that says why", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="shop-coder">
          <AgentRuntimeProvider agentName="shop-coder" sessionKey={KEY}>
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(history.loading).toBe(false));
    expect(history.damagedChat).toBeNull();

    const file = new File(["a,b"], "costs.csv", { type: "text/csv" });
    await act(async () => {
      await mocks.runtime!
        .onNew({
          content: [{ type: "text", text: "Add up these costs" }],
          attachments: [{ file, name: "costs.csv", contentType: "text/csv" }],
        })
        .catch(() => {});
    });

    // The file was uploaded and the message did go out, so what follows is the runtime's refusal and nothing earlier.
    expect(mocks.uploadChatAttachment).toHaveBeenCalledTimes(1);
    expect(mocks.gateway.request.mock.calls.filter(([method]) => method === "agent")).toHaveLength(1);
    expect(mocks.setText).toHaveBeenLastCalledWith("Add up these costs");
    expect(mocks.addAttachment.mock.calls).toEqual([[file]]);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(history.damagedChat).toEqual({ replaceable: true });
  });
});
