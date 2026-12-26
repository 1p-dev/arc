/** @vitest-environment jsdom */

/**
 * End-to-end start-time Run on behaviour through `ChatModelProvider` + `AgentRuntimeProvider`:
 * - Must-fix #1: a harness agent's new chat picking `runOn: "arc"` starts on a regular `:aa:` key
 *   (never `:acp:`, which the runtime refuses).
 * - Must-fix #2: remote, hosted, and read-only chats expose `runOnBlocked: true` on `useChatComposer`.
 * - Must-fix #4 & Should-fix #10: `onNew` carries `sessionOverrides.runOn` to `agent` RPC; a refused
 *   first send keeps `runOn` and `chatStartedRef === false` so retrying sends the same pick, and once
 *   accepted, `chatStartedRef` flips true and `runOn` clears.
 * - A slash command as the first message carries every pick, as an ordinary one does.
 * - When the first message fails before it is sent, or the server refuses it, the next one starts the chat, with
 *   every pick.
 * - The voice setup card's button starts a new chat with the picks too.
 * - A pick made while the first message is on its way goes into the queue behind it, before the next message.
 * - A message sent while a pool pick is still being checked waits for it, before the chat has started too.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberHarnessAgents } from "@/lib/harness-agents";

type OutgoingMessage = {
  content: Array<{ type: "text"; text: string }>;
  attachments?: Array<{ file: File; name: string; contentType: string }>;
};

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const gateway = {
    status: "connected",
    error: null,
    httpBaseUrl: "mock://gateway",
    snapshot: null,
    serverInfo: null,
    features: { methods: ["chat.history.page"], events: [] },
    request: vi.fn(),
    signedUrl: async (url: string) => url,
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  let capturedRuntime: { onNew: (msg: OutgoingMessage) => Promise<void> } | null = null;
  let capturedSendAudio: ((recording: { blob: Blob; durationMs: number; jobId?: string; ownerId?: string; sessionKey?: string }) => Promise<void>) | null = null;
  let roster: Array<{ id: string; executionKind?: string; harness?: { id: string } }> = [];
  let projectScope: { enabled: boolean; allProjects: boolean; scopeProjectId: string | undefined } = {
    enabled: false,
    allProjects: false,
    scopeProjectId: undefined,
  };
  const composer = { text: "" };
  return {
    gateway,
    composer,
    emit: (event: string, payload: unknown) => {
      for (const handler of [...(listeners.get(event) ?? [])]) handler(payload);
    },
    setText: vi.fn((text: string) => {
      composer.text = text;
    }),
    addAttachment: vi.fn(),
    uploadChatAttachment: vi.fn(),
    toast: { success: vi.fn(), error: vi.fn() },
    getRuntime: () => capturedRuntime,
    setRuntime: (r: typeof capturedRuntime) => {
      capturedRuntime = r;
    },
    getSendAudio: () => capturedSendAudio,
    setSendAudio: (fn: typeof capturedSendAudio) => {
      capturedSendAudio = fn;
    },
    getRoster: () => roster,
    setRoster: (next: typeof roster) => {
      roster = next;
    },
    getProject: () => projectScope,
    setProject: (next: typeof projectScope) => {
      projectScope = next;
    },
  };
});

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@assistant-ui/react", () => ({
  AssistantRuntimeProvider: ({ children }: { children: React.ReactNode }) => children,
  useExternalStoreRuntime: (adapter: { onNew: (msg: OutgoingMessage) => Promise<void> }) => {
    mocks.setRuntime(adapter);
    return {
      thread: {
        composer: {
          getState: () => ({ text: mocks.composer.text }),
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
  useFeatures: () => ({ methods: ["chat.history.page"], events: [] }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => mocks.getRoster(),
}));
vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ setChatActive: vi.fn() }),
  parseAgentIdFromKey: (key: string) => {
    const parts = key.split(":");
    return parts[0] === "agent" && parts[1] ? parts[1] : null;
  },
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.getProject(),
  useProjectOptional: () => mocks.getProject(),
}));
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
vi.mock("@/hooks/useComposerAttachmentUpload", () => ({
  useComposerAttachmentUpload: () => async () => ({ attachments: [], attachmentRefs: [] }),
}));
vi.mock("@/contexts/AudioRecordingContext", () => ({
  AudioRecordingProvider: ({
    onSendAudio,
    children,
  }: {
    onSendAudio: (recording: { blob: Blob; durationMs: number; jobId?: string; ownerId?: string; sessionKey?: string }) => Promise<void>;
    children: React.ReactNode;
  }) => {
    mocks.setSendAudio(onSendAudio);
    return children;
  },
}));
vi.mock("@/lib/voice-media-store", () => {
  const jobs = new Map<string, { id: string; ownerId: string; sessionKey: string; blob: Blob; chunkCount: number; byteLength: number }>();
  return {
    getVoiceMediaStore: () => ({
      open: async () => {},
      getJob: async (id: string) => jobs.get(id) ?? null,
      createJob: async (init: { ownerId: string; sessionKey: string }) => {
        const id = `job-${jobs.size + 1}`;
        const job = { id, ownerId: init.ownerId, sessionKey: init.sessionKey, blob: new Blob(["a"]), chunkCount: 1, byteLength: 1 };
        jobs.set(id, job);
        return job;
      },
      finaliseJob: async (id: string, data: { blob: Blob }) => {
        const job = jobs.get(id);
        if (job) {
          job.blob = data.blob;
          job.byteLength = data.blob.size;
        }
      },
      checkpointJob: async () => {},
      reconstructBlob: async (id: string) => jobs.get(id)?.blob ?? new Blob(["a"]),
      deleteJob: async (id: string) => { jobs.delete(id); },
    }),
  };
});
vi.mock("@/lib/chat-attachment-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/chat-attachment-store")>();
  return {
    ...actual,
    uploadChatAttachment: mocks.uploadChatAttachment,
  };
});

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
} from "@/contexts/ChatModelContext";
import { AgentRuntimeProvider, useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { usePoolPick } from "@/components/pools/usePoolPick";
import { useSessionPools } from "@/components/pools/useSessionPools";
import { VoiceSetupCard } from "@/components/voice/VoiceSetupCard";
import type { PoolContext } from "@/gateway/poolContext";
import { readComposerDraft } from "@/lib/composer-drafts";
import { useOrdinaryChatPlace } from "@/hooks/useOrdinaryChatPlace";

let latest: {
  chat: ReturnType<typeof useChatModel>;
  started: { current: boolean };
  composer: ReturnType<typeof useChatComposer>;
};
/** Where the chat runs, as the message box was told at each render. */
let places: { isDraft: boolean; harness: string | null; known: boolean }[] = [];

function PlaceProbe() {
  const { sessionKey, isDraft } = useChatComposer();
  const { harness, known } = useOrdinaryChatPlace(sessionKey, isDraft === true);
  places.push({ isDraft: isDraft === true, harness, known });
  return null;
}

function Probe() {
  latest = {
    chat: useChatModel(),
    started: useChatModelChatStartedRef(),
    composer: useChatComposer(),
  };
  return null;
}

function defaultGatewayResponse(method: string) {
  if (method === "routing.test") {
    return {
      ok: true,
      payload: {
        route: { poolId: "default", primary: { provider: "openai", model: "gpt-6-sol" }, fallbacks: [], source: "default" },
        effort: [],
        activePool: { id: "default", name: "Default Pool", source: "default", exists: true },
        sessionPool: null,
        projectPoolPolicy: null,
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
  if (method === "agent") return { ok: true, payload: { runId: "run-1" } };
  return { ok: true, payload: {} };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.composer.text = "";
  places = [];
  mocks.setRuntime(null);
  mocks.setSendAudio(null);
  mocks.setRoster([]);
  mocks.setProject({ enabled: false, allProjects: false, scopeProjectId: undefined });
  rememberHarnessAgents([]);
  mocks.gateway.request.mockImplementation(async (method: string) => defaultGatewayResponse(method));
  mocks.uploadChatAttachment.mockResolvedValue({
    workspaceId: "ws-1",
    path: "uploads/voice.webm",
    mimeType: "audio/webm",
    fileName: "voice.webm",
    size: 5,
  });
});

afterEach(() => {
  rememberHarnessAgents([]);
  cleanup();
});

describe("AgentRuntimeProvider start-time Run on integration", () => {
  it("switches a harness agent's new :acp: key to a regular :aa: key when runOn is arc", async () => {
    rememberHarnessAgents([{ id: "coder-claude", harness: { id: "claude", machine: "studio-pc" } as never }]);

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="coder-claude">
          <AgentRuntimeProvider agentName="coder-claude">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(latest.composer.sessionKey).toMatch(/^agent:coder-claude:acp:/));

    // Picking Arc switches the unsent new-chat key off :acp: to a regular :aa: key.
    await act(async () => {
      latest.chat.selectRunOn("arc");
    });
    await waitFor(() => expect(latest.composer.sessionKey).toMatch(/^agent:coder-claude:aa:/));

    await act(async () => {
      await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Hello Arc" }] });
    });

    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(1);
    expect(String(agentCalls[0].sessionKey)).toMatch(/^agent:coder-claude:aa:/);
    expect(String(agentCalls[0].sessionKey)).not.toContain(":acp:");
    expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "arc" });
  });

  it("keeps runOn and chatStartedRef=false if the first send is refused, then retries and drains on accept", async () => {
    let attempt = 0;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent") {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "Claude Code unavailable right now." } };
        }
        return { ok: true, payload: { runId: "run-2" } };
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });
    expect(latest.chat.runOn).toBe("claude");

    // First send is refused: pick and unstarted state must remain intact for retry.
    let firstError: unknown = null;
    await act(async () => {
      try {
        await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Try once" }] });
      } catch (err) {
        firstError = err;
      }
    });
    expect(firstError).toBeInstanceOf(Error);

    expect(latest.started.current).toBe(false);
    expect(latest.chat.runOn).toBe("claude");

    // Retry succeeds: carries the same runOn pick, then marks chat started and drains runOn.
    await act(async () => {
      await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Try once" }] });
    });

    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(2);
    expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "claude" });
    expect(agentCalls[1].sessionOverrides).toMatchObject({ runOn: "claude" });
    expect(latest.started.current).toBe(true);
    await waitFor(() => expect(latest.chat.runOn).toBeNull());
  });

  it("keeps runOn and chatStartedRef=false if a first voice send is refused, then retries and drains on accept", async () => {
    let attempt = 0;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent") {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "Codex unavailable right now." } };
        }
        return { ok: true, payload: { runId: "run-voice-2" } };
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("codex");
    });

    const recording = { blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 };
    let firstError: unknown = null;
    await act(async () => {
      try {
        await mocks.getSendAudio()!(recording);
      } catch (err) {
        firstError = err;
      }
    });
    expect(firstError).toBeInstanceOf(Error);

    expect(latest.started.current).toBe(false);
    expect(latest.chat.runOn).toBe("codex");

    await act(async () => {
      await mocks.getSendAudio()!(recording);
    });

    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(2);
    expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "codex" });
    expect(agentCalls[1].sessionOverrides).toMatchObject({ runOn: "codex" });
    expect(latest.started.current).toBe(true);
    await waitFor(() => expect(latest.chat.runOn).toBeNull());
  });

  it("marks runOnBlocked=true on remote-agent, hosted, and read-only chats", () => {
    mocks.setRoster([{ id: "peer-agent", executionKind: "a2a" }]);

    const { rerender } = render(
      <MemoryRouter>
        <ChatModelProvider agentId="peer-agent">
          <AgentRuntimeProvider agentName="peer-agent">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(latest.composer.runOnBlocked).toBe(true);

    mocks.setRoster([{ id: "assistant", executionKind: "embedded" }]);
    rerender(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(latest.composer.runOnBlocked).toBe(false);

    rerender(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant" readOnly>
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(latest.composer.runOnBlocked).toBe(true);

    rerender(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider
            agentName="assistant"
            sessionKey="agent:assistant:a2a:0123456789abcdef"
          >
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    expect(latest.composer.runOnBlocked).toBe(true);
  });

  it("stamps non-default project with session_index.setProject before the first agent call", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-alpha" });
    const callOrder: string[] = [];
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "session_index.setProject" || method === "agent") {
        callOrder.push(method);
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });
    await act(async () => {
      await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Hello project" }] });
    });

    expect(callOrder).toEqual(["session_index.setProject", "agent"]);
  });

  it("sends runOn only on the first in-flight start while a quick follow-up queues without runOn, and restores runOn if the first start is refused", async () => {
    let resolveFirstAgent: ((res: { ok: boolean; payload?: unknown; error?: unknown }) => void) | null = null;
    let agentAttempt = 0;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "agent") {
        agentAttempt += 1;
        if (agentAttempt === 1) {
          return await new Promise((resolve) => {
            resolveFirstAgent = resolve;
          });
        }
        return { ok: true, payload: { runId: "run-retry" } };
      }
      if (method === "chat.queue.enqueue") {
        const overrides = params.sessionOverrides as Record<string, unknown> | undefined;
        if (overrides && "runOn" in overrides) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "unsupported runOn" } };
        }
        return {
          ok: true,
          payload: { queue: { sessionKey: params.sessionKey, revision: 2, paused: false, items: [] } },
        };
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    // Fire send #1 (stays in flight) and send #2 right behind it.
    let firstSendErr: unknown = null;
    let firstPromise: Promise<void> | null = null;
    await act(async () => {
      firstPromise = mocks
        .getRuntime()!
        .onNew({ content: [{ type: "text", text: "First" }] })
        .catch((err) => {
          firstSendErr = err;
        });
      // Wait for first agent request to be issued.
      await Promise.resolve();
      await Promise.resolve();
      await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Second while in flight" }] });
    });

    const enqueueCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "chat.queue.enqueue")
      .map(([, p]) => p as Record<string, unknown>);
    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0].sessionOverrides).toBeUndefined();

    // Now refuse send #1: in-flight flag must clear so retry carries runOn again.
    await act(async () => {
      resolveFirstAgent!({ ok: false, error: { code: "INVALID_REQUEST", message: "Refused" } });
      await firstPromise;
    });
    expect(firstSendErr).toBeInstanceOf(Error);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.runOn).toBe("claude");

    await act(async () => {
      await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Retry first" }] });
    });
    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(2);
    expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "claude" });
    expect(agentCalls[1].sessionOverrides).toMatchObject({ runOn: "claude" });
  });

  it("rebinds an unsent voice note recorded on :aa: when retried after switching back to :acp:, while still rejecting a foreign chat's note", async () => {
    rememberHarnessAgents([{ id: "coder-claude", harness: { id: "claude", machine: "studio-pc" } as never }]);
    let attempt = 0;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent") {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, error: { code: "INVALID_REQUEST", message: "Refused on Arc" } };
        }
        return { ok: true, payload: { runId: "run-voice-acp" } };
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="coder-claude">
          <AgentRuntimeProvider agentName="coder-claude">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    // Pick Arc (:aa:), send voice note -> refused, leaving recording.sessionKey bound to :aa:.
    await act(async () => {
      latest.chat.selectRunOn("arc");
    });
    await waitFor(() => expect(latest.composer.sessionKey).toMatch(/^agent:coder-claude:aa:/));

    const recording: { blob: Blob; durationMs: number; jobId?: string; ownerId?: string; sessionKey?: string } = {
      blob: new Blob(["voice-switch"], { type: "audio/webm" }),
      durationMs: 1400,
    };
    let refusedErr: unknown = null;
    await act(async () => {
      try {
        await mocks.getSendAudio()!(recording);
      } catch (err) {
        refusedErr = err;
      }
    });
    expect(refusedErr).toBeInstanceOf(Error);
    expect(recording.sessionKey).toMatch(/^agent:coder-claude:aa:/);

    // Switch back to Auto (:acp:) and retry the same recording -> must rebind cleanly and succeed on :acp:.
    await act(async () => {
      latest.chat.selectRunOn("auto");
    });
    await waitFor(() => expect(latest.composer.sessionKey).toMatch(/^agent:coder-claude:acp:/));

    await act(async () => {
      await mocks.getSendAudio()!(recording);
    });
    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(2);
    expect(String(agentCalls[1].sessionKey)).toMatch(/^agent:coder-claude:acp:/);
    expect(recording.sessionKey).toMatch(/^agent:coder-claude:acp:/);

    // A recording belonging to a genuinely different chat must still be refused.
    let foreignErr: unknown = null;
    await act(async () => {
      try {
        await mocks.getSendAudio()!({
          blob: new Blob(["other"], { type: "audio/webm" }),
          durationMs: 500,
          sessionKey: "agent:other-agent:aa:foreign-1",
        });
      } catch (err) {
        foreignErr = err;
      }
    });
    expect(String(foreignErr)).toMatch(/belongs to another chat/i);
  });

  it("caps a hanging session_index.setProject stamp at ~2.5s so agent still goes out", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-slow" });
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "session_index.setProject") {
        // Never resolves: simulates a stalled stamp RPC.
        return await new Promise(() => {});
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    vi.useFakeTimers();
    try {
      let sendDone = false;
      const sendPromise = mocks
        .getRuntime()!
        .onNew({ content: [{ type: "text", text: "Do not stall" }] })
        .then(() => {
          sendDone = true;
        });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_600);
        await Promise.resolve();
      });

      expect(sendDone).toBe(true);
      await sendPromise;

      const agentCalls = mocks.gateway.request.mock.calls
        .filter(([m]) => m === "agent")
        .map(([, p]) => p as Record<string, unknown>);
      expect(agentCalls).toHaveLength(1);
      expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "claude" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds a follow-up fired during the first start's project stamp so it cannot overtake send #1 or drop runOn", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-race" });
    let resolveStamp: ((res: { ok: boolean; payload: unknown }) => void) | null = null;
    let resolveFirstAgent: ((res: { ok: boolean; payload: unknown }) => void) | null = null;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "session_index.setProject") {
        return await new Promise((resolve) => {
          resolveStamp = resolve;
        });
      }
      if (method === "agent") {
        return await new Promise((resolve) => {
          resolveFirstAgent = resolve;
        });
      }
      if (method === "chat.queue.enqueue") {
        return {
          ok: true,
          payload: { queue: { sessionKey: params.sessionKey, revision: 2, paused: false, items: [] } },
        };
      }
      return defaultGatewayResponse(method);
    });

    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );

    await act(async () => {
      latest.chat.selectRunOn("claude");
    });

    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    await act(async () => {
      firstPromise = mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "First with claude" }] });
      await Promise.resolve();
      // Fire send #2 while send #1 is still awaiting session_index.setProject (before agent).
      secondPromise = mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Second during stamp" }] });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Send #2 must NOT have overtaken send #1 to call `agent`.
    expect(mocks.gateway.request.mock.calls.filter(([m]) => m === "agent")).toHaveLength(0);

    // Release send #1's project stamp -> send #1 must reach `agent` with runOn, and send #2 queues without runOn.
    await act(async () => {
      resolveStamp!({ ok: true, payload: { ok: true } });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const agentCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "agent")
      .map(([, p]) => p as Record<string, unknown>);
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0].message).toBe("First with claude");
    expect(agentCalls[0].sessionOverrides).toMatchObject({ runOn: "claude" });

    await act(async () => {
      await secondPromise;
      resolveFirstAgent!({ ok: true, payload: { runId: "run-1" } });
      await firstPromise;
    });

    const enqueueCalls = mocks.gateway.request.mock.calls
      .filter(([m]) => m === "chat.queue.enqueue")
      .map(([, p]) => p as Record<string, unknown>);
    expect(enqueueCalls).toHaveLength(1);
    expect(enqueueCalls[0].text).toBe("Second during stamp");
    expect(enqueueCalls[0].sessionOverrides).toBeUndefined();
  });
});

const callsOf = (method: string) =>
  mocks.gateway.request.mock.calls.filter(([m]) => m === method).map(([, p]) => p as Record<string, unknown>);
const send = (text: string, attachments?: OutgoingMessage["attachments"]) =>
  act(async () => {
    await mocks.getRuntime()!.onNew({ content: [{ type: "text", text }], ...(attachments ? { attachments } : {}) });
  });
const renderChat = (
  props: Partial<React.ComponentProps<typeof AgentRuntimeProvider>> = {},
  agentId = "assistant",
  extra: React.ReactNode = null,
) =>
  render(
    <MemoryRouter>
      <ChatModelProvider agentId={agentId}>
        <AgentRuntimeProvider agentName={agentId} {...props}>
          <Probe />
          {extra}
        </AgentRuntimeProvider>
      </ChatModelProvider>
    </MemoryRouter>,
  );

/** The gateway of a chat that takes commands and queues what is sent while a reply runs. */
function answerCommandsAndQueue() {
  mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "chat.queue.enqueue") {
      return {
        ok: true,
        payload: { queue: { sessionKey: params.sessionKey, revision: 2, paused: false, items: [] } },
      };
    }
    if (method !== "chat.send") return defaultGatewayResponse(method);
    // The command's end, once the page has the reply and is listening for it.
    setTimeout(() => mocks.emit("chat", { runId: "run-command", state: "final" }), 0);
    const appliedOverrides = Object.keys((params.sessionOverrides as Record<string, unknown> | undefined) ?? {});
    return { ok: true, payload: { runId: "run-command", appliedOverrides } };
  });
}

describe("a new chat whose first message is a slash command", () => {
  beforeEach(answerCommandsAndQueue);

  it("carries every pick and files the chat under its project", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-alpha" });
    renderChat();
    await act(async () => {
      await latest.chat.selectPool("work");
      latest.chat.selectModel("openai/gpt-6-sol");
      latest.chat.selectEffort("high");
      latest.chat.selectRunOn("claude");
    });

    await send("/status now");

    expect(callsOf("chat.send")).toHaveLength(1);
    expect(callsOf("chat.send")[0]).toMatchObject({
      message: "/status now",
      sessionOverrides: { poolId: "work", poolCoversChildren: true, model: "openai/gpt-6-sol", thinkingLevel: "high", runOn: "claude" },
    });
    expect(callsOf("chat.send")[0]).not.toHaveProperty("runOn");
    expect(callsOf("session_index.setProject")).toEqual([
      expect.objectContaining({ sessionKey: callsOf("chat.send")[0].sessionKey, projectId: "proj-alpha" }),
    ]);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(latest.started.current).toBe(true);
    expect(latest.chat.peekPendingSessionSettings()).toEqual({});
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it.each([
    ["Fast", () => latest.chat.selectFast(true), { fastMode: true, fastModeCostShown: true }],
    ["Auto", () => latest.chat.selectAuto(), { autoModel: true }],
  ])("carries a pick of %s", async (_name, pick, picks) => {
    renderChat();
    await act(async () => pick());
    await send("  /status");
    expect(callsOf("chat.send").map((p) => p.sessionOverrides)).toEqual([picks]);
  });

  it("gives the command and its file back when the server refuses it, and the next one carries the picks again", async () => {
    const answer = mocks.gateway.request.getMockImplementation()!;
    let refused = false;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method !== "chat.send" || refused) return answer(method, params);
      refused = true;
      return { ok: false, error: { code: "INVALID_REQUEST", message: "The account pools can't be read now." } };
    });
    renderChat();
    await act(async () => void (await latest.chat.selectPool("work")));
    const file = new File(["a,b"], "costs.csv", { type: "text/csv" });

    await act(async () => {
      await expect(
        mocks.getRuntime()!.onNew({
          content: [{ type: "text", text: "/status now" }],
          attachments: [{ file, name: "costs.csv", contentType: "text/csv" }],
        }),
      ).rejects.toBeInstanceOf(Error);
    });

    expect(mocks.toast.error.mock.calls).toEqual([["The account pools can't be read now."]]);
    expect(mocks.composer.text).toBe("/status now");
    expect(mocks.addAttachment.mock.calls).toEqual([[file]]);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.poolDraft).toMatchObject({ poolId: "work", sent: false });

    await send("/status now");
    expect(callsOf("chat.send").at(-1)!.sessionOverrides).toMatchObject({ poolId: "work" });
    expect(latest.started.current).toBe(true);
  });

  it("keeps the picks when it is a stop, which starts nothing", async () => {
    const answer = mocks.gateway.request.getMockImplementation()!;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) =>
      method === "chat.send" ? { ok: true, payload: { ok: true, aborted: false, runIds: [] } } : answer(method, params),
    );
    renderChat();
    await act(async () => void (await latest.chat.selectPool("work")));

    await send("/stop");
    expect(latest.started.current).toBe(false);

    await send("Hello");
    expect(callsOf("agent")[0].sessionOverrides).toMatchObject({ poolId: "work" });
  });

  it("goes out to an agent on another installation, which takes no picks with any message", async () => {
    mocks.setRoster([{ id: "assistant", executionKind: "a2a" }]);
    renderChat();
    await act(async () => {
      await latest.chat.selectPool("work");
    });

    await send("/status");

    expect(callsOf("chat.send").map((p) => p.message)).toEqual(["/status"]);
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("goes out with Run on alone, which the command carries", async () => {
    renderChat();
    await act(async () => latest.chat.selectRunOn("claude"));

    await send("/status");

    expect(callsOf("chat.send")).toHaveLength(1);
    expect(callsOf("chat.send")[0]).toMatchObject({ message: "/status", sessionOverrides: { runOn: "claude" } });
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("goes out with nothing picked, a cleared pick included", async () => {
    renderChat();
    await act(async () => {
      await latest.chat.selectPool("work");
      await latest.chat.selectPool(null);
    });

    await send("/status");

    expect(callsOf("chat.send")).toHaveLength(1);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(latest.started.current).toBe(true);
  });

  it("goes out in a chat Arc starts itself with settings of its own", async () => {
    renderChat({
      sessionKey: "agent:assistant:aa:11111111-1111-4111-8111-111111111111",
      autoSendMessage: { text: "/status", displayText: "/status", sessionOverrides: { skills: ["job-triage"] } },
    });

    await waitFor(() => expect(callsOf("chat.send")).toHaveLength(1));
    expect(callsOf("chat.send")[0].sessionOverrides).toEqual({ skills: ["job-triage"] });
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });
});

describe("what the server says it stored of a new chat's picks", () => {
  /** An `agent` that takes the first message and names what it stored; the chat's route then names a stored pool. */
  const storing = (appliedOverrides: string[], extra: Record<string, unknown> = {}) => {
    let storedPool: string | undefined;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "agent") {
        const sent = params.sessionOverrides as { poolId?: string } | undefined;
        if (appliedOverrides.includes("poolId")) storedPool = sent?.poolId;
        return { ok: true, payload: { runId: "run-1", appliedOverrides, ...extra } };
      }
      if (method === "routing.test" && storedPool && (params.context as { chatSessionKey?: string }).chatSessionKey) {
        const { payload } = defaultGatewayResponse(method) as { payload: { route: Record<string, unknown> } };
        return {
          ok: true,
          payload: {
            ...payload,
            route: { ...payload.route, poolId: storedPool },
            activePool: { id: storedPool, name: "Work", source: "session_explicit", exists: true },
            sessionPool: { poolId: storedPool, assignedBy: "operator", coversChildren: true },
          },
        };
      }
      if (method !== "chat.queue.enqueue") return defaultGatewayResponse(method);
      return { ok: true, payload: { queue: { sessionKey: params.sessionKey, revision: 2, paused: false, items: [] } } };
    });
  };
  const pick = () =>
    act(async () => {
      await latest.chat.selectPool("work");
      latest.chat.selectModel("openai/gpt-6-sol");
    });

  it("writes a pool it left out before the next message", async () => {
    storing(["model"]);
    renderChat();
    await pick();
    await send("First");
    await send("Second");
    expect(callsOf("chat.queue.enqueue").map((p) => p.patch ?? p.text)).toEqual([
      { poolId: "work", poolCoversChildren: true },
      "Second",
    ]);
  });

  it("drops a model it refused, which the chat says already, and keeps the rest", async () => {
    storing(["poolId", "poolCoversChildren"], { modelRefused: { message: "No account for gpt-6-sol is in Work." } });
    renderChat();
    await pick();
    await send("First");
    expect(callsOf("agent")[0].sessionOverrides).toMatchObject({ poolId: "work" });
    expect(callsOf("chat.queue.enqueue")).toEqual([]);
    expect(callsOf("sessions.patch")).toEqual([]);
    expect(latest.chat.activeModel).toBeNull();
    expect(latest.chat.poolId).toBe("work");
  });
});

describe("a new chat whose first message fails before it is sent", () => {
  beforeEach(answerCommandsAndQueue);

  const file = new File(["a,b"], "costs.csv", { type: "text/csv" });
  const recording = () => ({ blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 });
  /** Holds the next upload open; the returned call makes it fail. */
  const holdUpload = () => {
    let fail!: () => void;
    mocks.uploadChatAttachment.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = () => reject(new Error("Failed to fetch"));
        }),
    );
    return async () => {
      await waitFor(() => expect(mocks.uploadChatAttachment).toHaveBeenCalled());
      fail();
    };
  };
  const start = (text: string, attachments?: OutgoingMessage["attachments"]) =>
    mocks.getRuntime()!.onNew({ content: [{ type: "text", text }], ...(attachments ? { attachments } : {}) });
  const withFile = [{ file, name: "costs.csv", contentType: "text/csv" }];
  const pick = () =>
    act(async () => {
      await latest.chat.selectPool("work");
      latest.chat.selectModel("openai/gpt-6-sol");
      latest.chat.selectEffort("high");
      latest.chat.selectRunOn("claude");
    });
  const PICKS = { poolId: "work", model: "openai/gpt-6-sol", thinkingLevel: "high", runOn: "claude" };

  it("starts with the next message, every pick and the project, and queues the rest in order", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-alpha" });
    renderChat();
    await pick();
    const failUpload = holdUpload();

    await act(async () => {
      const first = start("First", withFile).catch((error) => error);
      const rest = [start("Second"), start("Third"), start("Fourth")];
      await failUpload();
      expect(await first).toBeInstanceOf(Error);
      await Promise.all(rest);
    });

    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("agent")[0]).toMatchObject({ message: "Second", sessionOverrides: PICKS });
    expect(callsOf("session_index.setProject").at(-1)).toMatchObject({
      sessionKey: callsOf("agent")[0].sessionKey,
      projectId: "proj-alpha",
    });
    expect(callsOf("chat.queue.enqueue").map((p) => p.text)).toEqual(["Third", "Fourth"]);
    for (const queued of callsOf("chat.queue.enqueue")) expect(queued.sessionOverrides).toBeUndefined();
    expect(mocks.composer.text).toBe("First");
    expect(latest.started.current).toBe(true);
    expect(latest.chat.peekPendingSessionSettings()).toEqual({});
  });

  it("starts with a command that comes next, and gives the failed message back", async () => {
    renderChat();
    await pick();
    const failUpload = holdUpload();

    await act(async () => {
      const first = start("First", withFile).catch((error) => error);
      const second = start("/status");
      await failUpload();
      expect(await first).toBeInstanceOf(Error);
      await second;
    });

    expect(callsOf("agent")).toEqual([]);
    expect(callsOf("chat.send").map((p) => p.message)).toEqual(["/status"]);
    expect(callsOf("chat.send")[0].sessionOverrides).toMatchObject(PICKS);
    expect(mocks.composer.text).toBe("First");
    expect(latest.started.current).toBe(true);
  });

  it("starts with a voice note that was waiting", async () => {
    renderChat();
    await pick();
    const failUpload = holdUpload();

    await act(async () => {
      const first = start("First", withFile).catch((error) => error);
      const note = mocks.getSendAudio()!(recording());
      await failUpload();
      expect(await first).toBeInstanceOf(Error);
      await note;
    });

    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("agent")[0].sessionOverrides).toMatchObject(PICKS);
    expect(latest.started.current).toBe(true);
  });

  it("starts with the message behind a voice note that failed", async () => {
    renderChat();
    await pick();
    const failUpload = holdUpload();

    await act(async () => {
      const note = mocks.getSendAudio()!(recording()).catch((error) => error);
      const second = start("Second");
      await failUpload();
      expect(await note).toBeInstanceOf(Error);
      await second;
    });

    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("agent")[0]).toMatchObject({ message: "Second", sessionOverrides: PICKS });
  });

  it("uses the chat's key as it is when the turn comes, if Run on moved it meanwhile", async () => {
    rememberHarnessAgents([{ id: "coder-claude", harness: { id: "claude", machine: "studio-pc" } as never }]);
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-alpha" });
    renderChat({}, "coder-claude");
    const failUpload = holdUpload();

    let first!: Promise<unknown>;
    let second!: Promise<void>;
    await act(async () => {
      first = start("First", withFile).catch((error) => error);
      second = start("Second");
    });
    await act(async () => latest.chat.selectRunOn("arc"));
    await act(async () => {
      await failUpload();
      expect(await first).toBeInstanceOf(Error);
      await second;
    });

    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("agent")[0].sessionKey).toMatch(/^agent:coder-claude:aa:/);
    expect(callsOf("session_index.setProject").at(-1)?.sessionKey).toBe(callsOf("agent")[0].sessionKey);
  });
});

describe("a new chat whose first message the server refuses", () => {
  const PICKS = { poolId: "work", model: "openai/gpt-6-sol" };
  const WITH_RUN_ON = { ...PICKS, runOn: "claude" };
  const TOO_LONG = {
    code: "INVALID_REQUEST",
    message: "Inline user text is too large.",
    details: {
      inlineUserTurnRejected: true,
      code: "inline_user_turn_rejected",
      attemptedBytes: 30_721,
      limitBytes: 30_720,
    },
  };
  // Recording a refusal can create the chat, and the server then refuses "Run on" in it: only the tests where it keeps
  // refusing pick one.
  const RECORDED = {
    code: "INVALID_REQUEST",
    message: "Claude Code was not started.",
    details: { chatFailurePersisted: true },
  };
  /** Refuses the first `times` messages with `error`, then takes them. */
  const refuse = (error: unknown, times = 1) => {
    let left = times;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent" && left > 0) {
        left -= 1;
        return { ok: false, error };
      }
      return defaultGatewayResponse(method);
    });
  };
  const pick = (picks: typeof PICKS & { runOn?: string }) =>
    act(async () => {
      await latest.chat.selectPool(picks.poolId);
      latest.chat.selectModel(picks.model);
      if (picks.runOn) latest.chat.selectRunOn(picks.runOn);
    });

  it.each([
    ["is too long, and its text comes back once", TOO_LONG, "First", WITH_RUN_ON],
    ["is recorded in the chat", RECORDED, "", PICKS],
  ])("keeps the picks for the next message when it %s", async (_name, error, draft, picks) => {
    refuse(error);
    renderChat();
    await pick(picks);

    await send("First");

    expect(mocks.composer.text).toBe(draft);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.peekPendingSessionSettings()).toMatchObject(picks);

    await send("Second");
    expect(callsOf("agent").map((p) => p.message)).toEqual(["First", "Second"]);
    expect(callsOf("agent")[1].sessionOverrides).toMatchObject(picks);
    expect(latest.started.current).toBe(true);
    expect(latest.chat.peekPendingSessionSettings()).toEqual({});
  });

  it("sends the picks every time while the server keeps refusing them", async () => {
    refuse(RECORDED, 2);
    renderChat();
    await pick(WITH_RUN_ON);

    await send("First");
    await send("Second");

    expect(callsOf("agent")).toHaveLength(2);
    for (const call of callsOf("agent")) expect(call.sessionOverrides).toMatchObject(WITH_RUN_ON);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.peekPendingSessionSettings()).toMatchObject(WITH_RUN_ON);
  });

  it("keeps them after a refused voice note too", async () => {
    refuse(RECORDED);
    renderChat();
    await pick(PICKS);

    await act(async () => {
      await mocks.getSendAudio()!({ blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 });
    });
    expect(latest.started.current).toBe(false);

    await send("Second");
    expect(callsOf("agent")).toHaveLength(2);
    expect(callsOf("agent")[1].sessionOverrides).toMatchObject(PICKS);
  });
});

describe("a new chat whose picked model the account pool can't run", () => {
  beforeEach(answerCommandsAndQueue);

  const REASON =
    "This chat can't start on GPT-6 Sol: No account for GPT-6 Sol is in Work. Nothing was sent. Pick another model or choose Your routing, then send the message again.";
  const file = new File(["a,b"], "costs.csv", { type: "text/csv" });
  /** Refuses a first message that names a model, as the server does, and takes one that names none. */
  const refuseTheModel = () => {
    const answer = mocks.gateway.request.getMockImplementation()!;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const model = (params?.sessionOverrides as { model?: string } | undefined)?.model;
      if ((method !== "agent" && method !== "chat.send") || !model) return answer(method, params);
      return {
        ok: false,
        error: { code: "INVALID_REQUEST", message: REASON, details: { reason: "picked_model_refused", model } },
      };
    });
  };
  const pick = () =>
    act(async () => {
      await latest.chat.selectPool("work");
      latest.chat.selectModel("openai/gpt-6-sol");
      latest.chat.selectRunOn("arc");
    });

  it.each([
    ["message", "Hello", "agent"],
    ["slash command", "/status", "chat.send"],
  ])("gives a %s and its file back with the reason, and sends it once the model is taken off", async (_name, text, method) => {
    refuseTheModel();
    renderChat();
    await pick();

    await act(async () => {
      await expect(
        mocks.getRuntime()!.onNew({
          content: [{ type: "text", text }],
          attachments: [{ file, name: "costs.csv", contentType: "text/csv" }],
        }),
      ).rejects.toBeInstanceOf(Error);
    });

    expect(mocks.toast.error.mock.calls).toEqual([[REASON]]);
    expect(mocks.composer.text).toBe(text);
    expect(mocks.addAttachment.mock.calls).toEqual([[file]]);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.activeModel).toBe("openai/gpt-6-sol");

    await act(async () => latest.chat.selectModel(null));
    await send(text);
    expect(callsOf(method)).toHaveLength(2);
    expect(callsOf(method)[1].sessionOverrides).toEqual({ poolId: "work", poolCoversChildren: true, runOn: "arc" });
    expect(latest.started.current).toBe(true);
  });

  it.each([
    ["message", "Hello", "agent"],
    ["slash command", "/status", "chat.send"],
  ])("gives a %s back with the server's reason when the picked pool can't be read now, and keeps the picks", async (_name, text, method) => {
    const unread =
      "The account pools can't be read now, so the account pool picked for this chat can't be used. Nothing was sent. Try again in a moment.";
    const answer = mocks.gateway.request.getMockImplementation()!;
    let refused = false;
    mocks.gateway.request.mockImplementation(async (called: string, params: Record<string, unknown>) => {
      if (called !== method || refused) return answer(called, params);
      refused = true;
      return { ok: false, error: { code: "UNAVAILABLE", message: unread, details: { reason: "picks_refused", pick: "poolId" } } };
    });
    renderChat();
    await pick();

    await act(async () => {
      await expect(mocks.getRuntime()!.onNew({ content: [{ type: "text", text }] })).rejects.toBeInstanceOf(Error);
    });
    expect(mocks.toast.error.mock.calls).toEqual([[unread]]);
    expect(mocks.composer.text).toBe(text);

    await send(text);
    expect(callsOf(method)[1].sessionOverrides).toMatchObject({ poolId: "work", model: "openai/gpt-6-sol", runOn: "arc" });
  });

  it("does not carry the pick over to another new chat", async () => {
    refuseTheModel();
    const view = renderChat();
    await pick();
    await act(async () => void (await mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Hello" }] }).catch(() => {})));
    view.unmount();

    renderChat();
    expect(latest.chat.peekPendingSessionSettings()).toEqual({});
    await send("Hello");
    expect(callsOf("agent").at(-1)!.sessionOverrides).toBeUndefined();
    expect(latest.started.current).toBe(true);
  });
});

describe("the voice setup card's button in a new chat", () => {
  beforeEach(answerCommandsAndQueue);

  const PICKS = { poolId: "work", model: "openai/gpt-6-sol" };
  const card = <VoiceSetupCard need={{ kind: "connect" }} onDone={() => {}} />;
  const press = () =>
    act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Set up voice calling" }));
    });
  const pick = () =>
    act(async () => {
      await latest.chat.selectPool("work");
      latest.chat.selectModel("openai/gpt-6-sol");
    });

  it("starts the chat with the picks and the project, and later messages follow it", async () => {
    mocks.setProject({ enabled: true, allProjects: false, scopeProjectId: "proj-alpha" });
    const onChatStarted = vi.fn();
    renderChat({ onChatStarted }, "assistant", card);
    await pick();
    await act(async () => latest.chat.selectRunOn("claude"));

    await press();

    await waitFor(() => expect(latest.started.current).toBe(true));
    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("agent")[0]).toMatchObject({ message: "Set up voice calling", sessionOverrides: { ...PICKS, runOn: "claude" } });
    const sessionKey = callsOf("agent")[0].sessionKey;
    expect(callsOf("session_index.setProject")).toEqual([expect.objectContaining({ sessionKey, projectId: "proj-alpha" })]);
    expect(latest.chat.peekPendingSessionSettings()).toEqual({});
    await waitFor(() => expect(onChatStarted.mock.calls).toEqual([[sessionKey]]));

    await send("Second");
    expect(callsOf("agent")).toHaveLength(1);
    expect(callsOf("chat.queue.enqueue").map((p) => p.text)).toEqual(["Second"]);
    expect(callsOf("chat.queue.enqueue")[0].sessionOverrides).toBeUndefined();
  });

  it.each([
    ["with a message on screen", { code: "INVALID_REQUEST", message: "No such pool." }, 1],
    [
      "with a refusal recorded in the chat",
      { code: "INVALID_REQUEST", message: "No such pool.", details: { chatFailurePersisted: true } },
      0,
    ],
  ])("keeps the picks for the next message when the server refuses it %s", async (_name, error, toasts) => {
    let refused = false;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      if (method === "agent" && !refused) {
        refused = true;
        return { ok: false, error };
      }
      return defaultGatewayResponse(method);
    });
    renderChat({}, "assistant", card);
    await pick();

    await press();

    await waitFor(() => expect(callsOf("agent")).toHaveLength(1));
    expect(callsOf("agent")[0].sessionOverrides).toMatchObject(PICKS);
    expect(mocks.toast.error).toHaveBeenCalledTimes(toasts);
    expect(latest.started.current).toBe(false);
    expect(latest.chat.peekPendingSessionSettings()).toMatchObject(PICKS);

    await send("Second");
    expect(callsOf("agent")).toHaveLength(2);
    expect(callsOf("agent")[1]).toMatchObject({ message: "Second", sessionOverrides: PICKS });
    expect(latest.started.current).toBe(true);
  });

  it("sends as before in a chat that exists", async () => {
    const onChatStarted = vi.fn();
    renderChat(
      { sessionKey: "agent:assistant:aa:22222222-2222-4222-8222-222222222222", onChatStarted },
      "assistant",
      card,
    );

    await press();

    await waitFor(() => expect(callsOf("agent")).toHaveLength(1));
    expect(callsOf("agent")[0].message).toBe("Set up voice calling");
    expect(callsOf("agent")[0].sessionOverrides).toBeUndefined();
    expect(onChatStarted).not.toHaveBeenCalled();
  });
});

describe("a pick made while a new chat's first message is on its way", () => {
  type Row = { kind: string; state?: string; patch?: Record<string, unknown>; text?: string; sessionOverrides?: unknown };
  let rows: Array<Row & Record<string, unknown>> = [];
  let revision = 0;
  let refuseSettings = false;
  /** The pool on the chat's row: the runtime stores the first message's as it accepts that message. */
  let storedPool: string | null = null;
  let acceptFirst!: () => void;
  const key = () => latest.composer.sessionKey;
  const snapshot = () => ({ sessionKey: key(), paused: false, pauseReason: null, revision: (revision += 1), items: rows });

  const routeOfRow = () => {
    const generic = defaultGatewayResponse("routing.test");
    if (!storedPool) return generic;
    return {
      ok: true,
      payload: {
        ...generic.payload,
        route: { poolId: storedPool, primary: { provider: "openai", model: "gpt-6-sol" }, fallbacks: [], source: "default" },
        activePool: { id: storedPool, name: storedPool, source: "session_explicit", exists: true },
        sessionPool: { poolId: storedPool, assignedBy: "operator", coversChildren: true },
      },
    };
  };
  const storePoolOf = (picks: unknown) => {
    const { poolId } = (picks ?? {}) as { poolId?: string };
    if (poolId) storedPool = poolId;
  };

  /** A gateway that holds the first message open, stores its pool, and lists its queue as the runtime does. */
  beforeEach(() => {
    rows = [];
    revision = 0;
    refuseSettings = false;
    storedPool = null;
    const accepted = new Promise<void>((resolve) => {
      acceptFirst = resolve;
    });
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "agent") {
        await accepted;
        storePoolOf(params.sessionOverrides);
        return { ok: true, payload: { runId: "run-1" } };
      }
      if (method === "routing.test" && (params.context as { chatSessionKey?: string } | undefined)?.chatSessionKey) {
        return routeOfRow();
      }
      if (method === "sessions.patch" && "poolId" in params) {
        storedPool = params.poolId as string | null;
        return { ok: true, payload: {} };
      }
      if (method === "chat.queue.list") return { ok: true, payload: snapshot() };
      if (method !== "chat.queue.enqueue") return defaultGatewayResponse(method);
      if (params.kind === "session-settings" && refuseSettings) {
        return { ok: false, error: { code: "INVALID_REQUEST", message: "The change was refused." } };
      }
      if (params.kind === "message") storePoolOf(params.sessionOverrides);
      rows = [...rows, { ...params, kind: String(params.kind), deliveryId: `d${rows.length}`, state: "queued" }];
      return { ok: true, payload: { queue: snapshot() } };
    });
  });

  /** Only a voice note over 20 MB starts a chat through the queue; a shorter one goes out like a typed message. */
  const uploadsALongNote = () =>
    mocks.uploadChatAttachment.mockResolvedValue({
      workspaceId: "ws-1",
      path: "uploads/voice.webm",
      mimeType: "audio/webm",
      fileName: "voice.webm",
      size: 20 * 1024 * 1024 + 1,
    });
  const start = (text: string) => mocks.getRuntime()!.onNew({ content: [{ type: "text", text }] });
  const note = () => mocks.getSendAudio()!({ blob: new Blob(["voice"], { type: "audio/webm" }), durationMs: 1200 });
  const pickPool = (poolId: string | null) => act(async () => void (await latest.chat.selectPool(poolId)));
  /** What went into the queue, in order: a settings change's patch, a message's text and pool. */
  const queued = () =>
    callsOf("chat.queue.enqueue").map((p) =>
      p.kind === "session-settings" ? p.patch : [p.displayText, (p.sessionOverrides as { poolId?: string } | undefined)?.poolId],
    );

  /** Sends a first message with pool A, picks while it is on its way, sends a second and lets the first be accepted. */
  const pickDuringFirst = async (pick: () => void | Promise<unknown>) => {
    let sends!: Promise<unknown>[];
    await pickPool("pool-a");
    await act(async () => {
      sends = [start("First")];
    });
    await act(async () => void (await pick()));
    await act(async () => {
      sends.push(start("Second"));
    });
    expect(callsOf("chat.queue.enqueue")).toEqual([]);
    await act(async () => {
      acceptFirst();
      await Promise.all(sends);
    });
  };

  it("goes in behind the first message and before the next one", async () => {
    renderChat();
    await pickDuringFirst(() => latest.chat.selectPool("pool-b"));

    expect(callsOf("agent").map((p) => p.sessionOverrides)).toEqual([{ poolId: "pool-a", poolCoversChildren: true }]);
    expect(queued()).toEqual([{ poolId: "pool-b", poolCoversChildren: true }, ["Second", undefined]]);
    expect(callsOf("sessions.patch")).toEqual([]);
    expect(latest.chat.poolDraft).toMatchObject({ poolId: "pool-b", sent: false });
  });

  it("takes the first message's pool off when the person goes back to the usual one", async () => {
    renderChat();
    await pickDuringFirst(() => latest.chat.selectPool(null));
    expect(queued()).toEqual([{ poolId: null }, ["Second", undefined]]);
  });

  it("writes a newer model and effort together", async () => {
    renderChat();
    await pickDuringFirst(() => latest.chat.selectModel("openai/gpt-6-sol", "high"));
    expect(queued()[0]).toEqual({ model: "openai/gpt-6-sol", thinkingLevel: "high" });
  });

  it("stops the next message and gives it back when the server refuses the change", async () => {
    refuseSettings = true;
    renderChat();
    await pickDuringFirst(() => latest.chat.selectPool("pool-b"));

    expect(queued()).toEqual([{ poolId: "pool-b", poolCoversChildren: true }]);
    expect(mocks.toast.error.mock.calls).toEqual([["The change was refused."]]);
    expect(mocks.composer.text).toBe("Second");
    // The picker shows what pays again: the pool the first message carried.
    await waitFor(() => expect(latest.chat.poolDraft).toBeNull());
    expect(latest.chat.poolId).toBe("pool-a");
  });

  it("carries the newer pick with the next message when the first one is refused", async () => {
    const answer = mocks.gateway.request.getMockImplementation()!;
    let refused = false;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      const res = await answer(method, params);
      if (method !== "agent" || refused) return res;
      refused = true;
      return { ok: false, error: { code: "INVALID_REQUEST", message: "Not now.", details: { chatFailurePersisted: true } } };
    });
    renderChat();
    await pickDuringFirst(() => latest.chat.selectPool("pool-b"));

    expect(callsOf("agent").map((p) => [p.message, (p.sessionOverrides as { poolId: string }).poolId])).toEqual([
      ["First", "pool-a"],
      ["Second", "pool-b"],
    ]);
    expect(queued()).toEqual([]);
  });

  it.each([
    ["Run on", () => latest.chat.selectRunOn("claude")],
    ["Auto", () => latest.chat.selectAuto()],
  ])("says that %s can't change any more, and sends the message the second time", async (name, pick) => {
    renderChat();
    await pickDuringFirst(pick);

    expect(mocks.toast.error.mock.calls).toEqual([
      [`${name} can't change once a chat has started. Your message wasn't sent. Send it again to go on here, or start a new chat.`],
    ]);
    expect(queued()).toEqual([]);
    expect(mocks.composer.text).toBe("Second");

    await send("Second");
    expect(queued()).toEqual([["Second", undefined]]);
  });

  it("goes in behind a short first voice note, which keeps the pool it was sent with", async () => {
    renderChat();
    await pickPool("pool-a");
    let sent!: Promise<unknown>;
    await act(async () => {
      sent = note();
    });
    await waitFor(() => expect(callsOf("agent")).toHaveLength(1));
    await pickPool("pool-b");
    expect(queued()).toEqual([]);
    await act(async () => {
      acceptFirst();
      await sent;
    });

    expect(callsOf("agent")[0].sessionOverrides).toEqual({ poolId: "pool-a", poolCoversChildren: true });
    expect(queued()).toEqual([{ poolId: "pool-b", poolCoversChildren: true }]);
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it("never reaches a long first voice note, which keeps the pool it was sent with", async () => {
    uploadsALongNote();
    renderChat();
    await pickPool("pool-a");
    await act(async () => void (await note()));
    expect(queued()).toEqual([["Voice note", "pool-a"]]);

    await pickPool("pool-b");
    await send("Second");

    expect(queued()).toEqual([["Voice note", "pool-a"], { poolId: "pool-b" }, ["Second", undefined]]);
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it("never reaches a long voice note sent after a first message that was refused and stayed in the chat", async () => {
    uploadsALongNote();
    const answer = mocks.gateway.request.getMockImplementation()!;
    let refusedId: unknown;
    let shown = false;
    mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
      if (method === "agent") {
        refusedId = params.idempotencyKey;
        return { ok: false, error: { code: "INVALID_REQUEST", message: "Not now.", details: { chatFailurePersisted: true } } };
      }
      if (method !== "chat.history.page" || !refusedId) return answer(method, params);
      shown = true;
      const page = { sessionId: "s1", hasMore: false, oldestSeq: 1, latestSeq: 2, totalCount: 2, lineage: "l1", throughSeq: 2, rev: "2" };
      const messages = [
        { role: "user", content: "First", __playerOne: { id: "m1", seq: 1, clientMessageId: refusedId } },
        {
          role: "user",
          content: "[system] Not now.",
          playerOneSystem: { type: "api-error", severity: "error", data: { runId: refusedId, rawError: "Not now." } },
          __playerOne: { id: "m2", seq: 2 },
        },
      ];
      return { ok: true, payload: { ...page, messages } };
    });
    renderChat();
    await send("First");
    await waitFor(() => expect(shown).toBe(true));
    expect(latest.started.current).toBe(false);

    await act(async () => void (await note()));
    await pickPool("pool-b");

    expect(queued()).toEqual([["Voice note", undefined], { poolId: "pool-b" }]);
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it("never reaches a long first voice note that carries no pool", async () => {
    uploadsALongNote();
    renderChat();
    await act(async () => void (await note()));
    await pickPool("pool-b");

    expect(queued()).toEqual([["Voice note", undefined], { poolId: "pool-b" }]);
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it("goes into the queue as long as an earlier change waits there, which would be applied over it", async () => {
    uploadsALongNote();
    renderChat();
    await act(async () => void (await note()));
    await pickPool("pool-b");
    // The voice note's turn is over; the change waits for the next message.
    await act(async () => {
      rows = rows.filter((row) => row.kind === "session-settings");
      mocks.emit("chat.queue", snapshot());
    });
    await pickPool("pool-c");

    expect(queued().at(-1)).toEqual({ poolId: "pool-c" });
    expect(callsOf("sessions.patch")).toEqual([]);
  });

  it("shows a long voice note's pool again when the change is taken out of the queue", async () => {
    uploadsALongNote();
    renderChat();
    await pickPool("pool-a");
    await act(async () => void (await note()));
    await pickPool("pool-b");
    // The change still waits, so an answer about the chat's row doesn't take it off the icon.
    await act(async () => mocks.emit("sessions.changed", { sessionKey: key(), reason: "patch" }));
    expect(latest.chat.poolDraft).toMatchObject({ poolId: "pool-b", sent: false });
    expect(latest.chat.poolId).toBe("pool-b");

    await act(async () => {
      rows = rows.filter((row) => row.kind !== "session-settings");
      mocks.emit("chat.queue", snapshot());
    });
    await waitFor(() => expect(latest.chat.poolDraft).toBeNull());
    expect(latest.chat.poolId).toBe("pool-a");
  });

  describe("another pool set for the chat while its first message waits", () => {
    let setInSettings!: (poolId: string) => Promise<boolean>;
    /** Chat settings' own read and write of the chat's pool. */
    function SettingsPage() {
      setInSettings = useSessionPools(useChatComposer().sessionKey).apply;
      return null;
    }

    it.each([
      ["in Chat settings", () => setInSettings("pool-b")],
      [
        "in another tab",
        async () => {
          storedPool = "pool-b";
          mocks.emit("sessions.changed", { sessionKey: key(), reason: "patch" });
        },
      ],
    ])("is the one the chat names when it was set %s, since it pays for that message", async (_where, setPool) => {
      uploadsALongNote();
      renderChat({}, "assistant", <SettingsPage />);
      await pickPool("pool-a");
      await act(async () => void (await note()));
      expect(queued()).toEqual([["Voice note", "pool-a"]]);
      expect(latest.chat.poolId).toBe("pool-a");

      await act(async () => void (await setPool()));
      await waitFor(() => expect(latest.chat.poolId).toBe("pool-b"));
      expect(latest.chat.poolDraft).toBeNull();
      // Written to the chat, not behind the message.
      expect(queued()).toEqual([["Voice note", "pool-a"]]);
    });
  });

  describe("while its rules are still being read", () => {
    const RULES: PoolContext = {
      activePool: {
        id: "default",
        name: "Default Pool",
        source: "default",
        exists: true,
        payerSummary: null,
        inheritedFallback: null,
      },
      sessionPool: null,
      projectPoolPolicy: {
        projectId: "p1",
        projectName: "Example Org",
        defaultPoolId: null,
        allowedPools: ["pool-a", "pool-b"],
        effectiveAllowedPools: ["default", "pool-a", "pool-b"],
      },
    };
    const ONLY_DEFAULT: PoolContext = {
      ...RULES,
      projectPoolPolicy: { ...RULES.projectPoolPolicy!, allowedPools: [], effectiveAllowedPools: ["default"] },
    };
    let pickInBox!: (poolId: string | null) => void;
    let answerRules!: (rules: PoolContext | null) => void;
    let rulesRead!: Promise<PoolContext | null>;

    /** The message box's own pick, with the read before its write held open. */
    function BoxPick() {
      const chat = useChatModel();
      const { sessionKey } = useChatComposer();
      const { pick, dialog } = usePoolPick({
        chatKey: sessionKey ?? null,
        pools: [],
        value: null,
        context: RULES,
        coversChildren: true,
        readNow: () => rulesRead,
        apply: (poolId) => chat.selectPool(poolId),
        holdSend: chat.holdSendUntil,
      });
      pickInBox = pick;
      return <>{dialog}</>;
    }

    const refuseFirst = () => {
      const answer = mocks.gateway.request.getMockImplementation()!;
      let refused = false;
      mocks.gateway.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
        const res = await answer(method, params);
        if (method !== "agent" || refused) return res;
        refused = true;
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Not now.", details: { chatFailurePersisted: true } },
        };
      });
    };
    const started = () =>
      callsOf("agent").map((p) => [p.message, (p.sessionOverrides as { poolId?: string } | undefined)?.poolId]);

    /** The first message leaves with pool A, `poolId` is picked in the box, and a second message is sent. */
    const pickThenSend = async (poolId: string) => {
      const sends: Promise<unknown>[] = [];
      await pickPool("pool-a");
      await act(async () => void sends.push(start("First")));
      await act(async () => pickInBox(poolId));
      await act(async () => void sends.push(start("Second")));
      expect(started()).toEqual([["First", "pool-a"]]);
      expect(queued()).toEqual([]);
      return sends;
    };
    const settle = (sends: Promise<unknown>[]) =>
      act(async () => {
        acceptFirst();
        await Promise.all(sends);
      });

    beforeEach(() => {
      rulesRead = new Promise((resolve) => {
        answerRules = resolve;
      });
      renderChat({}, "assistant", <BoxPick />);
    });

    it("keeps the next message behind the pick", async () => {
      const sends = await pickThenSend("pool-b");
      await act(async () => answerRules(RULES));
      await settle(sends);
      expect(queued()).toEqual([{ poolId: "pool-b", poolCoversChildren: true }, ["Second", undefined]]);
    });

    it.each([
      ["can't be read", null],
      ["ask for a yes first", ONLY_DEFAULT],
    ])("gives the next message back when they %s", async (_what, rules) => {
      const sends = await pickThenSend("pool-b");
      await act(async () => answerRules(rules));
      await settle(sends);
      expect(queued()).toEqual([]);
      expect(mocks.composer.text).toBe("Second");
    });

    it("gives back every message that waited for a pick that isn't saved", async () => {
      const sends = await pickThenSend("pool-b");
      await act(async () => void sends.push(start("Third")));
      await act(async () => answerRules(null));
      await settle(sends);
      expect(started()).toEqual([["First", "pool-a"]]);
      expect(queued()).toEqual([]);
      expect(mocks.composer.text).toBe("Second\n\nThird");
    });

    it("keeps the messages behind the pick as the chat's draft when the chat is left before it starts", async () => {
      const sends = await pickThenSend("pool-b");
      await act(async () => answerRules(RULES));
      await act(async () => void sends.push(start("Third")));
      const { draftId } = latest.composer;
      cleanup();
      await settle(sends);
      expect(started()).toEqual([["First", "pool-a"]]);
      expect(queued()).toEqual([]);
      expect(readComposerDraft(draftId)).toBe("Second\n\nThird");
    });

    it.each(["pool-b", "pool-a"])("starts the chat with %s when the first message is refused meanwhile", async (poolId) => {
      refuseFirst();
      const sends = await pickThenSend(poolId);
      await act(async () => answerRules(RULES));
      await settle(sends);
      expect(started()).toEqual([
        ["First", "pool-a"],
        ["Second", poolId],
      ]);
      expect(queued()).toEqual([]);
    });

    it("waits after a first message that was refused and stayed in the chat", async () => {
      refuseFirst();
      acceptFirst();
      await pickPool("pool-a");
      await send("First");
      expect(latest.started.current).toBe(false);

      await act(async () => pickInBox("pool-b"));
      let second!: Promise<unknown>;
      await act(async () => {
        second = start("Second");
      });
      expect(started()).toEqual([["First", "pool-a"]]);
      await act(async () => {
        answerRules(RULES);
        await second;
      });
      expect(started()).toEqual([
        ["First", "pool-a"],
        ["Second", "pool-b"],
      ]);
    });
  });
});

describe("where an ordinary agent's chat runs, through the real providers", () => {
  const chat = (sessionKey?: string) => (
    <MemoryRouter>
      <ChatModelProvider agentId="assistant">
        <AgentRuntimeProvider agentName="assistant" sessionKey={sessionKey}>
          <Probe />
          <PlaceProbe />
        </AgentRuntimeProvider>
      </ChatModelProvider>
    </MemoryRouter>
  );
  type Answer = { ok: boolean; payload?: unknown };
  const session = (row: Record<string, unknown> | null): Answer => ({ ok: true, payload: { session: row } });

  beforeEach(() => mocks.setRoster([{ id: "assistant", executionKind: "embedded" }]));

  it("never takes an opened chat for a draft, so nothing is known until its row is read", async () => {
    let answerRow: (answer: Answer) => void = () => {};
    mocks.gateway.request.mockImplementation((method: string) =>
      method === "session_index.get"
        ? new Promise<Answer>((resolve) => (answerRow = resolve))
        : Promise.resolve(defaultGatewayResponse(method)),
    );
    render(chat("agent:assistant:aa:opened-by-link"));
    await waitFor(() => expect(latest.started.current).toBe(true));
    expect(places.length).toBeGreaterThan(0);
    expect(places.filter((place) => place.isDraft || place.known)).toEqual([]);

    await act(async () => answerRow(session({ harness: "claude" })));
    await waitFor(() => expect(places.at(-1)).toEqual({ isDraft: false, harness: "claude", known: true }));
    expect(places.filter((place) => place.known && place.harness === null)).toEqual([]);
  });

  it("keeps the place the first message was sent with until the row answers, then follows the row", async () => {
    let accept: () => void = () => {};
    let answerRow: ((answer: Answer) => void) | null = null;
    let sent = false;
    mocks.gateway.request.mockImplementation((method: string) => {
      if (method === "agent") {
        return new Promise<Answer>((resolve) => {
          accept = () => {
            sent = true;
            resolve({ ok: true, payload: { runId: "run-1" } });
          };
        });
      }
      if (method === "session_index.get") {
        return sent ? new Promise<Answer>((resolve) => (answerRow = resolve)) : Promise.resolve(session(null));
      }
      return Promise.resolve(defaultGatewayResponse(method));
    });
    render(chat());
    await act(async () => latest.chat.selectRunOn("claude"));
    expect(places.at(-1)).toEqual({ isDraft: true, harness: null, known: true });

    let send: Promise<void> = Promise.resolve();
    await act(async () => {
      send = mocks.getRuntime()!.onNew({ content: [{ type: "text", text: "Hello" }] });
    });
    await waitFor(() => expect(mocks.gateway.request.mock.calls.some(([method]) => method === "agent")).toBe(true));
    // Changed while the first message is on its way: that message still went to Claude Code.
    await act(async () => latest.chat.selectRunOn("arc"));
    await act(async () => {
      accept();
      await send;
    });
    await waitFor(() => expect(places.at(-1)).toEqual({ isDraft: false, harness: "claude", known: true }));

    // The runtime ran it on Arc after all.
    await waitFor(() => expect(answerRow).not.toBeNull());
    await act(async () => answerRow!(session({})));
    await waitFor(() => expect(places.at(-1)).toEqual({ isDraft: false, harness: null, known: true }));
  });
});

describe("fast mode cleared by the server in an open chat", () => {
  const KEY = "agent:assistant:aa:open-chat";
  let stored: { fastMode?: boolean };

  /** Opens a started chat whose row has fast mode on. */
  async function openChat() {
    stored = { fastMode: true };
    mocks.gateway.request.mockImplementation(async (method: string) => {
      const answer = defaultGatewayResponse(method);
      return method === "chat.activity" ? { ...answer, payload: { ...answer.payload, ...stored } } : answer;
    });
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant" sessionKey={KEY}>
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(latest.chat.activeFast).toBe(true));
  }

  // After a reset, or on a route that became an Auto pick, the next turn asks Auto and its pick takes fast mode off.
  it("shows it off once Auto has picked the chat's model", async () => {
    await openChat();
    stored = {};
    act(() => mocks.emit("sessions.changed", { sessionKey: KEY, reason: "auto-model" }));
    await waitFor(() => expect(latest.chat.activeFast).toBeNull());
  });

  it("shows it off when another page or an agent cleared it", async () => {
    await openChat();
    stored = {};
    act(() => mocks.emit("sessions.changed", { sessionKey: KEY, reason: "patch" }));
    await waitFor(() => expect(latest.chat.activeFast).toBeNull());
  });

  it("shows it off after the chat was reset", async () => {
    await openChat();
    stored = {};
    act(() => mocks.emit("sessions.changed", { sessionKey: KEY, reason: "reset" }));
    await waitFor(() => expect(latest.chat.activeFast).toBeNull());
  });

  it.each<[string, boolean | null]>([
    ["off when its model was refused, which leaves Fast out", null],
    ["on when the chat has both", true],
  ])("shows a new chat's Fast %s", async (_name, fastMode) => {
    let sent = false;
    mocks.gateway.request.mockImplementation(async (method: string) => {
      const answer = defaultGatewayResponse(method);
      if (method === "agent") sent = true;
      return method === "chat.activity" && sent ? { ...answer, payload: { ...answer.payload, fastMode } } : answer;
    });
    renderChat();
    await act(async () => latest.chat.selectModel("openai/gpt-6-sol", null, true));
    await send("Hello");

    expect(callsOf("agent")[0].sessionOverrides).toEqual({
      model: "openai/gpt-6-sol",
      fastMode: true,
      fastModeCostShown: true,
    });
    await waitFor(() => expect(latest.chat.activeFast).toBe(fastMode));
  });

  it("does not take a chat the server has said nothing about for a cleared one", async () => {
    render(
      <MemoryRouter>
        <ChatModelProvider agentId="assistant">
          <AgentRuntimeProvider agentName="assistant">
            <Probe />
          </AgentRuntimeProvider>
        </ChatModelProvider>
      </MemoryRouter>,
    );
    await act(async () => latest.chat.selectFast(true));
    await act(async () => {});
    expect(latest.chat.activeFast).toBe(true);
    expect(latest.chat.peekPendingSessionSettings()).toEqual({ fastMode: true, fastModeCostShown: true });
  });
});
