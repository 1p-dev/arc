/** @vitest-environment jsdom */

/**
 * Verifies that a start-time `runOn` harness pick reaches the gateway start call
 * (`sessionOverrides.runOn` of the `agent` RPC, or of `chat.send` for a first-turn slash command)
 * and is never silently dropped or rejected by `chat.queue.enqueue`.
 */
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import { notePastedShareLinks, resetPastedShareLinksForTests } from "@/lib/pasted-share-links";

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));

type RpcResponse = { ok: boolean; payload?: unknown; error?: unknown };

class StartRunOnGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://gateway";
  snapshot: { bootedAtMs?: number } | null = null;
  serverInfo = null;
  features: { methods: string[]; events: string[] } | null = {
    methods: ["chat.history.page"],
    events: [],
  };
  private subs = new Map<string, Set<(payload: unknown) => void>>();
  /** Mirrors runtime `hasPendingComposerQueueOrPaused` (`agent.ts:1361-1378`). */
  private queuePaused = new Set<string>();
  private queueHasItems = new Set<string>();

  request = vi.fn(
    async (method: string, params: Record<string, unknown>): Promise<RpcResponse> => {
      if (method === "chat.history.page") {
        return {
          ok: true,
          payload: {
            sessionId: "session-1",
            messages: [],
            hasMore: false,
            oldestSeq: null,
            latestSeq: 0,
            totalCount: 0,
            lineage: "lineage-1",
            throughSeq: 0,
            rev: "[]",
          },
        };
      }
      if (method === "chat.activity") {
        return {
          ok: true,
          payload: {
            status: null,
            activeRunId: null,
            sessionActivity: { state: "idle", active: false },
          },
        };
      }
      if (method === "agent") {
        const key = String(params.sessionKey ?? "");
        const overrides = params.sessionOverrides as Record<string, unknown> | undefined;
        // Mirror runtime `agent.ts:1361-1378`: when the queue is paused or has
        // pending items, `agent` routes into `enqueueComposerQueueMessage`, which
        // rejects `sessionOverrides.runOn` via `parseChatSessionOverrides`.
        if ((this.queuePaused.has(key) || this.queueHasItems.has(key)) && overrides && "runOn" in overrides) {
          return {
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: "sessionOverrides contains an unsupported field: runOn",
            },
          };
        }
        return { ok: true, payload: { runId: "run-1" } };
      }
      if (method === "chat.send") {
        setTimeout(() => {
          for (const handler of this.subs.get("chat") ?? []) {
            handler({ runId: "run-cmd-1", state: "final" });
          }
        }, 0);
        return { ok: true, payload: { runId: "run-cmd-1" } };
      }
      if (method === "chat.queue.pause") {
        const key = String(params.sessionKey ?? "");
        this.queuePaused.add(key);
        this.queueHasItems.add(key);
        return {
          ok: true,
          payload: {
            queue: {
              sessionKey: params.sessionKey,
              revision: 2,
              paused: true,
              pauseReason: "operator",
              items: [
                {
                  id: "q-1",
                  kind: "message",
                  text: "Already queued",
                  status: "queued",
                  createdAt: Date.now(),
                },
              ],
            },
          },
        };
      }
      if (method === "chat.queue.enqueue") {
        const overrides = params.sessionOverrides as Record<string, unknown> | undefined;
        if (overrides && "runOn" in overrides) {
          return {
            ok: false,
            error: {
              code: "INVALID_REQUEST",
              message: "sessionOverrides contains an unsupported field: runOn",
            },
          };
        }
        return {
          ok: true,
          payload: {
            queue: {
              sessionKey: params.sessionKey,
              revision: 3,
              paused: false,
              items: [],
            },
          },
        };
      }
      return { ok: true, payload: {} };
    },
  );

  on(event: string, handler: (payload: unknown) => void) {
    if (!this.subs.has(event)) this.subs.set(event, new Set());
    this.subs.get(event)!.add(handler);
    return () => this.subs.get(event)?.delete(handler);
  }
  onStatus() {
    return () => {};
  }
  calls(method: string) {
    return this.request.mock.calls.filter(([m]) => m === method).map(([, params]) => params);
  }
}

let gw: StartRunOnGateway;

function mountSync() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <GatewayContext.Provider value={gw as never}>{children}</GatewayContext.Provider>
  );
  return renderHook(() => useChatSync("agent:assistant:chat-new-1", { agentId: "assistant" }), {
    wrapper,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  gw = new StartRunOnGateway();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("useChatSync start-time runOn delivery", () => {
  it("sends sessionOverrides.runOn on the agent start call when a harness is picked", async () => {
    const { result } = mountSync();
    await act(async () => {
      await result.current.sendMessage("Fix the build", undefined, undefined, undefined, {
        sessionOverrides: { runOn: "claude" },
      });
    });

    const agentCalls = gw.calls("agent");
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0]).toMatchObject({
      sessionKey: "agent:assistant:chat-new-1",
      message: "Fix the build",
      sessionOverrides: { runOn: "claude" },
    });
  });

  it("omits runOn on the agent start call when on Auto", async () => {
    const { result } = mountSync();
    await act(async () => {
      await result.current.sendMessage("Hello there", undefined, undefined, undefined, undefined);
    });

    const agentCalls = gw.calls("agent");
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0].sessionOverrides).toBeUndefined();
  });

  it("routes an idle first-message voice note with runOn through agent instead of chat.queue.enqueue", async () => {
    const { result } = mountSync();
    await act(async () => {
      await result.current.sendMessage(
        "",
        undefined,
        [
          {
            mimeType: "audio/webm",
            fileName: "voice.webm",
            origin: "voice-recorder",
            workspaceId: "ws-1",
            path: "uploads/voice.webm",
            size: 21 * 1024 * 1024,
          },
        ],
        "Voice note",
        {
          requireDurableOutbox: true,
          sessionOverrides: { runOn: "claude" },
        },
      );
    });

    expect(gw.calls("chat.queue.enqueue")).toHaveLength(0);
    const agentCalls = gw.calls("agent");
    expect(agentCalls).toHaveLength(1);
    expect(agentCalls[0]).toMatchObject({
      sessionKey: "agent:assistant:chat-new-1",
      sessionOverrides: { runOn: "claude" },
    });
  });

  it("forwards every pick on chat.send when a new chat starts with a slash command", async () => {
    const { result } = mountSync();
    await act(async () => {
      await result.current.sendMessage("/status", undefined, undefined, undefined, {
        sessionOverrides: { runOn: "codex", poolId: "work", model: "openai/gpt-6-sol" },
      });
    });

    const chatSendCalls = gw.calls("chat.send");
    expect(chatSendCalls).toHaveLength(1);
    expect(chatSendCalls[0]).toMatchObject({
      sessionKey: "agent:assistant:chat-new-1",
      message: "/status",
      sessionOverrides: { runOn: "codex", poolId: "work", model: "openai/gpt-6-sol" },
    });
  });

  it("refuses start-time runOn cleanly without calling agent or chat.queue.enqueue when the composer queue is paused or has items", async () => {
    const { result } = mountSync();
    await act(async () => {
      result.current.pauseQueue();
    });
    expect(result.current.isQueuePaused).toBe(true);

    let thrown: unknown = null;
    await act(async () => {
      try {
        await result.current.sendMessage("Start with claude", undefined, undefined, undefined, {
          sessionOverrides: { runOn: "claude" },
        });
      } catch (err) {
        thrown = err;
      }
    });

    expect(thrown).toBeInstanceOf(Error);
    expect(gw.calls("chat.queue.enqueue")).toHaveLength(0);
    expect(gw.calls("agent")).toHaveLength(0);
  });

  it("never forwards runOn into chat.queue.enqueue on a hosted chat", async () => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gw as never}>{children}</GatewayContext.Provider>
    );
    const { result } = renderHook(
      () => useChatSync("agent:assistant:a2a:hosted-1", { agentId: "assistant", hostedChat: true }),
      { wrapper },
    );

    let thrown: unknown = null;
    try {
      await act(async () => {
        await result.current.sendMessage("Hi", undefined, undefined, undefined, {
          sessionOverrides: { runOn: "claude" },
        });
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect(gw.calls("chat.queue.enqueue")).toHaveLength(0);
  });
});

describe("useChatSync: who typed a message with a share's link", () => {
  const LINK = `https://owner.example/__a2a__/join/${"T".repeat(43)}`;
  const TEXT = `Join ${LINK}`;

  afterEach(() => resetPastedShareLinksForTests());

  async function agentParams(text: string, typedInComposer?: boolean) {
    const { result } = mountSync();
    await act(async () => {
      await result.current.sendMessage(text, undefined, undefined, undefined, { typedInComposer });
    });
    return gw.calls("agent")[0];
  }

  it("says so of the composer's own send with a link the person pasted", async () => {
    notePastedShareLinks(LINK);
    expect(await agentParams(TEXT, true)).toMatchObject({ message: TEXT, typedInComposer: true });
  });

  it("does not of a link that something else put in the composer", async () => {
    expect(await agentParams(TEXT, true)).not.toHaveProperty("typedInComposer");
  });

  it("does not of a message the page sends for them, whatever they pasted", async () => {
    notePastedShareLinks(LINK);
    expect(await agentParams(TEXT)).not.toHaveProperty("typedInComposer");
  });

  it("sends an ordinary message as an older runtime takes it", async () => {
    expect(await agentParams("Hello there", true)).not.toHaveProperty("typedInComposer");
  });
});
