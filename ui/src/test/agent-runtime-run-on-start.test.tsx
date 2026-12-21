/** @vitest-environment jsdom */

/**
 * End-to-end start-time Run on behaviour through `ChatModelProvider` + `AgentRuntimeProvider`:
 * - Must-fix #1: a harness agent's new chat picking `runOn: "arc"` starts on a regular `:aa:` key
 *   (never `:acp:`, which the runtime refuses).
 * - Must-fix #2: remote, hosted, and read-only chats expose `runOnBlocked: true` on `useChatComposer`.
 * - Must-fix #4 & Should-fix #10: `onNew` carries `sessionOverrides.runOn` to `agent` RPC; a refused
 *   first send keeps `runOn` and `chatStartedRef === false` so retrying sends the same pick, and once
 *   accepted, `chatStartedRef` flips true and `runOn` clears.
 */
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberHarnessAgents } from "@/lib/harness-agents";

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
    on: (event: string, handler: (payload: unknown) => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(handler);
      return () => listeners.get(event)?.delete(handler);
    },
    onStatus: () => () => {},
  };
  let capturedRuntime: { onNew: (msg: { content: Array<{ type: "text"; text: string }> }) => Promise<void> } | null = null;
  let capturedSendAudio: ((recording: { blob: Blob; durationMs: number; jobId?: string; ownerId?: string; sessionKey?: string }) => Promise<void>) | null = null;
  let roster: Array<{ id: string; executionKind?: string; harness?: { id: string } }> = [];
  let projectScope: { enabled: boolean; allProjects: boolean; scopeProjectId: string | undefined } = {
    enabled: false,
    allProjects: false,
    scopeProjectId: undefined,
  };
  return {
    gateway,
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
  useExternalStoreRuntime: (adapter: { onNew: (msg: { content: Array<{ type: "text"; text: string }> }) => Promise<void> }) => {
    mocks.setRuntime(adapter);
    return {
      thread: {
        composer: {
          getState: () => ({ text: "" }),
          setText: vi.fn(),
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
    uploadChatAttachment: async () => ({ workspaceId: "ws-1", path: "uploads/voice.webm", mimeType: "audio/webm", fileName: "voice.webm", size: 5 }),
  };
});

import {
  ChatModelProvider,
  useChatModel,
  useChatModelChatStartedRef,
} from "@/contexts/ChatModelContext";
import { AgentRuntimeProvider, useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";

let latest: {
  chat: ReturnType<typeof useChatModel>;
  started: { current: boolean };
  composer: ReturnType<typeof useChatComposer>;
};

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
  mocks.setRuntime(null);
  mocks.setSendAudio(null);
  mocks.setRoster([]);
  mocks.setProject({ enabled: false, allProjects: false, scopeProjectId: undefined });
  rememberHarnessAgents([]);
  mocks.gateway.request.mockImplementation(async (method: string) => defaultGatewayResponse(method));
});

afterEach(() => {
  rememberHarnessAgents([]);
  cleanup();
});

describe("AgentRuntimeProvider start-time Run on integration", () => {
  it("switches a harness agent's new :acp: key to a regular :aa: key when runOn is arc", async () => {
    rememberHarnessAgents([{ id: "coder-claude", harness: { id: "claude", machine: "host.example.com-wsl" } as never }]);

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
    rememberHarnessAgents([{ id: "coder-claude", harness: { id: "claude", machine: "host.example.com-wsl" } as never }]);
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
