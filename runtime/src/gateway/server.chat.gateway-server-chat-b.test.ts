import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createInMemorySessionStore } from "../acp/session.js";
import { AcpGatewayAgent } from "../acp/translator.js";
import { createAcpConnection } from "../acp/translator.test-helpers.js";
import type { GetReplyOptions } from "../auto-reply/types.js";
import { resolveSessionEntryByKey } from "../config/sessions.js";
import { emitAgentEvent, registerAgentRunContext } from "../infra/agent-events.js";
import { rawDataToString } from "../infra/ws.js";
import type { GatewayClient } from "./client.js";
import type { EventFrame } from "./protocol/index.js";
import { __setMaxChatHistoryMessagesBytesForTest } from "./server-constants.js";
import {
  connectOk,
  getReplyFromConfig,
  installGatewayTestHooks,
  mockGetReplyFromConfigOnce,
  onceMessage,
  removeSessionStoreFixtures,
  rpcReq,
  startServerWithClient,
  testState,
  writeSessionStore,
} from "./test-helpers.js";

// Full boot: the ACP bridge cases read a run's reply from the chat events the
// agent event listener turns it into, and the minimal boot skips that listener.
installGatewayTestHooks({ scope: "suite", minimalGateway: false });
const FAST_WAIT_OPTS = { timeout: 250, interval: 2 } as const;

const sendReq = (ws: { send: (payload: string) => void }, id: string, method: string, params: unknown) => {
  ws.send(
    JSON.stringify({
      type: "req",
      id,
      method,
      params,
    }),
  );
};

async function withGatewayChatHarness(
  run: (ctx: {
    ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"];
    createSessionDir: () => Promise<string>;
  }) => Promise<void>,
) {
  const tempDirs: string[] = [];
  const { server, ws } = await startServerWithClient();
  const createSessionDir = async () => {
    const sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-gw-"));
    tempDirs.push(sessionDir);
    testState.sessionStorePath = path.join(sessionDir, "sessions.json");
    return sessionDir;
  };

  try {
    await run({ ws, createSessionDir });
  } finally {
    __setMaxChatHistoryMessagesBytesForTest();
    testState.sessionStorePath = undefined;
    ws.close();
    await server.close();
    // A writer can still be landing while the walk removes the directory
    // (ENOTEMPTY on the hosted 0.3.218 battery). A turn a test starts is that
    // test's to settle (agent.wait); the helper waits for a chat read's entry
    // stamp and retries for the rest.
    await removeSessionStoreFixtures(tempDirs);
  }
}

async function writeMainSessionStore(extra?: Record<string, unknown>) {
  await writeSessionStore({
    entries: {
      main: { sessionId: "sess-main", updatedAt: Date.now(), ...extra },
    },
  });
}

async function writeMainSessionTranscript(sessionDir: string, lines: string[]) {
  await fs.writeFile(path.join(sessionDir, "sess-main.jsonl"), `${lines.join("\n")}\n`, "utf-8");
}

async function fetchHistoryMessages(ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"]): Promise<unknown[]> {
  const historyRes = await rpcReq<{ messages?: unknown[] }>(ws, "chat.history", {
    sessionKey: "main",
    limit: 1000,
  });
  expect(historyRes.ok).toBe(true);
  return historyRes.payload?.messages ?? [];
}

async function prepareMainHistoryHarness(params: {
  ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"];
  createSessionDir: () => Promise<string>;
  historyMaxBytes?: number;
  entry?: Record<string, unknown>;
}) {
  if (params.historyMaxBytes !== undefined) {
    __setMaxChatHistoryMessagesBytesForTest(params.historyMaxBytes);
  }
  await connectOk(params.ws);
  const sessionDir = await params.createSessionDir();
  await writeMainSessionStore(params.entry);
  return sessionDir;
}

describe("gateway server chat", () => {
  test("smoke: caps history payload and preserves routing metadata", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      const historyMaxBytes = 64 * 1024;
      const sessionDir = await prepareMainHistoryHarness({
        ws,
        createSessionDir,
        historyMaxBytes,
        // Seed the routing metadata with the initial entry: seeding the same
        // store path twice is a no-op now that the legacy JSON is migrated into
        // the SQLite store on first read.
        entry: { lastChannel: "whatsapp", lastTo: "+1555" },
      });

      const bigText = "x".repeat(2_000);
      const historyLines: string[] = [];
      for (let i = 0; i < 45; i += 1) {
        historyLines.push(
          JSON.stringify({
            message: {
              role: "user",
              content: [{ type: "text", text: `${i}:${bigText}` }],
              timestamp: Date.now() + i,
            },
          }),
        );
      }
      await writeMainSessionTranscript(sessionDir, historyLines);
      const messages = await fetchHistoryMessages(ws);
      const bytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
      expect(bytes).toBeLessThanOrEqual(historyMaxBytes);
      expect(messages.length).toBeLessThan(45);

      const sendRes = await rpcReq(ws, "chat.send", {
        sessionKey: "main",
        message: "hello",
        idempotencyKey: "idem-route",
      });
      expect(sendRes.ok).toBe(true);
      // The turn this send started writes its transcript into the fixture after
      // the send is answered. Unsettled, that write landed after the harness had
      // removed the fixture and recreated it (most runs), or under the removal,
      // failing it with ENOTEMPTY (the 0.3.218 battery).
      const settled = await rpcReq(ws, "agent.wait", { runId: "idem-route", timeoutMs: 5_000 });
      expect(settled.ok, JSON.stringify(settled.error)).toBe(true);
      expect(settled.payload?.waitExpired ?? false).toBe(false);

      const sessionStorePath = testState.sessionStorePath;
      if (!sessionStorePath) {
        throw new Error("expected session store path");
      }
      // Session state is SQLite-backed; loadSessionStore only sees the legacy
      // JSON, which the migration has already consumed.
      const stored = resolveSessionEntryByKey(sessionStorePath, "agent:main:main")?.entry as
        | { lastChannel?: string; lastTo?: string }
        | undefined;
      expect(stored?.lastChannel).toBe("whatsapp");
      expect(stored?.lastTo).toBe("+1555");
    });
  });

  test("chat.send does not force-disable block streaming", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      const spy = getReplyFromConfig;
      await connectOk(ws);

      await createSessionDir();
      await writeMainSessionStore();
      testState.agentConfig = { blockStreamingDefault: "on" };
      try {
        let capturedOpts: GetReplyOptions | undefined;
        mockGetReplyFromConfigOnce(async (_ctx, opts) => {
          capturedOpts = opts;
          return undefined;
        });

        const sendRes = await rpcReq(ws, "chat.send", {
          sessionKey: "main",
          message: "hello",
          idempotencyKey: "idem-block-streaming",
        });
        expect(sendRes.ok).toBe(true);

        await vi.waitFor(() => {
          expect(spy.mock.calls.length).toBeGreaterThan(0);
        }, FAST_WAIT_OPTS);

        expect(capturedOpts?.disableBlockStreaming).toBeUndefined();
      } finally {
        testState.agentConfig = undefined;
      }
    });
  });

  test("chat.history hard-caps single oversized nested payloads", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      const historyMaxBytes = 64 * 1024;
      const sessionDir = await prepareMainHistoryHarness({
        ws,
        createSessionDir,
        historyMaxBytes,
      });

      const hugeNestedText = "n".repeat(120_000);
      const oversizedLine = JSON.stringify({
        message: {
          role: "assistant",
          timestamp: Date.now(),
          content: [
            {
              type: "tool_result",
              toolUseId: "tool-1",
              output: {
                nested: {
                  payload: hugeNestedText,
                },
              },
            },
          ],
        },
      });
      await writeMainSessionTranscript(sessionDir, [oversizedLine]);
      const messages = await fetchHistoryMessages(ws);
      expect(messages.length).toBe(1);

      const serialized = JSON.stringify(messages);
      const bytes = Buffer.byteLength(serialized, "utf8");
      expect(bytes).toBeLessThanOrEqual(historyMaxBytes);
      expect(serialized).toContain("[chat.history omitted: message too large]");
      expect(serialized.includes(hugeNestedText.slice(0, 256))).toBe(false);
    });
  });

  test("chat.history keeps recent small messages when latest message is oversized", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      const historyMaxBytes = 64 * 1024;
      const sessionDir = await prepareMainHistoryHarness({
        ws,
        createSessionDir,
        historyMaxBytes,
      });

      const baseText = "s".repeat(1_200);
      const lines: string[] = [];
      for (let i = 0; i < 30; i += 1) {
        lines.push(
          JSON.stringify({
            message: {
              role: "user",
              timestamp: Date.now() + i,
              content: [{ type: "text", text: `small-${i}:${baseText}` }],
            },
          }),
        );
      }

      const hugeNestedText = "z".repeat(120_000);
      lines.push(
        JSON.stringify({
          message: {
            role: "assistant",
            timestamp: Date.now() + 1_000,
            content: [
              {
                type: "tool_result",
                toolUseId: "tool-1",
                output: {
                  nested: {
                    payload: hugeNestedText,
                  },
                },
              },
            ],
          },
        }),
      );

      await writeMainSessionTranscript(sessionDir, lines);
      const messages = await fetchHistoryMessages(ws);
      const serialized = JSON.stringify(messages);
      const bytes = Buffer.byteLength(serialized, "utf8");

      expect(bytes).toBeLessThanOrEqual(historyMaxBytes);
      expect(messages.length).toBeGreaterThan(1);
      expect(serialized).toContain("small-29:");
      expect(serialized).toContain("[chat.history omitted: message too large]");
      expect(serialized.includes(hugeNestedText.slice(0, 256))).toBe(false);
    });
  });

  test("chat.history preserves usage and cost metadata for assistant messages", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);

      const sessionDir = await createSessionDir();
      await writeMainSessionStore();

      await writeMainSessionTranscript(sessionDir, [
        JSON.stringify({
          message: {
            role: "assistant",
            timestamp: Date.now(),
            content: [{ type: "text", text: "hello" }],
            usage: { input: 12, output: 5, totalTokens: 17 },
            cost: { total: 0.0123 },
            details: { debug: true },
          },
        }),
      ]);

      const messages = await fetchHistoryMessages(ws);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({
        role: "assistant",
        usage: { input: 12, output: 5, totalTokens: 17 },
        cost: { total: 0.0123 },
      });
      expect(messages[0]).not.toHaveProperty("details");
    });
  });

  test("chat.history strips inline directives from displayed message text", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);

      const sessionDir = await createSessionDir();
      await writeMainSessionStore();

      const lines = [
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Hello [[reply_to_current]] world [[audio_as_voice]]" }],
            timestamp: Date.now(),
          },
        }),
        JSON.stringify({
          message: {
            role: "assistant",
            content: "A [[reply_to:abc-123]] B",
            timestamp: Date.now() + 1,
          },
        }),
        JSON.stringify({
          message: {
            role: "assistant",
            text: "[[ reply_to : 456 ]] C",
            timestamp: Date.now() + 2,
          },
        }),
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "text", text: "  keep padded  " }],
            timestamp: Date.now() + 3,
          },
        }),
      ];
      await writeMainSessionTranscript(sessionDir, lines);
      const messages = await fetchHistoryMessages(ws);
      expect(messages.length).toBe(4);

      const serialized = JSON.stringify(messages);
      expect(serialized.includes("[[reply_to")).toBe(false);
      expect(serialized.includes("[[audio_as_voice]]")).toBe(false);

      const first = messages[0] as { content?: Array<{ text?: string }> };
      const second = messages[1] as { content?: string };
      const third = messages[2] as { text?: string };
      const fourth = messages[3] as { content?: Array<{ text?: string }> };

      expect(first.content?.[0]?.text?.replace(/\s+/g, " ").trim()).toBe("Hello world");
      expect(second.content?.replace(/\s+/g, " ").trim()).toBe("A B");
      expect(third.text?.replace(/\s+/g, " ").trim()).toBe("C");
      expect(fourth.content?.[0]?.text).toBe("  keep padded  ");
    });
  });

  test("smoke: supports abort and idempotent completion", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      const spy = getReplyFromConfig;
      let aborted = false;
      await connectOk(ws);

      await createSessionDir();
      await writeMainSessionStore();

      mockGetReplyFromConfigOnce(async (_ctx, opts) => {
        opts?.onAgentRunStart?.(opts.runId ?? "idem-abort-1");
        const signal = opts?.abortSignal;
        await new Promise<void>((resolve) => {
          if (!signal || signal.aborted) {
            aborted = Boolean(signal?.aborted);
            resolve();
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return undefined;
      });

      const sendResP = onceMessage(ws, (o) => o.type === "res" && o.id === "send-abort-1", 2_000);
      sendReq(ws, "send-abort-1", "chat.send", {
        sessionKey: "main",
        message: "hello",
        idempotencyKey: "idem-abort-1",
        timeoutMs: 30_000,
      });

      const sendRes = await sendResP;
      expect(sendRes.ok).toBe(true);
      await vi.waitFor(() => {
        expect(spy.mock.calls.length).toBeGreaterThan(0);
      }, FAST_WAIT_OPTS);

      const inFlight = await rpcReq<{ status?: string }>(ws, "chat.send", {
        sessionKey: "main",
        message: "hello",
        idempotencyKey: "idem-abort-1",
      });
      expect(inFlight.ok).toBe(true);
      expect(["started", "in_flight", "ok"]).toContain(inFlight.payload?.status ?? "");

      const abortRes = await rpcReq<{ aborted?: boolean }>(ws, "chat.abort", {
        sessionKey: "main",
        runId: "idem-abort-1",
      });
      expect(abortRes.ok).toBe(true);
      expect(abortRes.payload?.aborted).toBe(true);
      await vi.waitFor(() => {
        expect(aborted).toBe(true);
      }, FAST_WAIT_OPTS);

      spy.mockClear();
      spy.mockResolvedValueOnce(undefined);

      const completeRes = await rpcReq<{ status?: string }>(ws, "chat.send", {
        sessionKey: "main",
        message: "hello",
        idempotencyKey: "idem-complete-1",
      });
      expect(completeRes.ok).toBe(true);

      await vi.waitFor(async () => {
        const again = await rpcReq<{ status?: string }>(ws, "chat.send", {
          sessionKey: "main",
          message: "hello",
          idempotencyKey: "idem-complete-1",
        });
        expect(again.ok).toBe(true);
        expect(again.payload?.status).toBe("ok");
      }, FAST_WAIT_OPTS);
    });
  });
});

describe("the ACP bridge's own session key (#771)", () => {
  type RpcOutcome = { method: string; ok: boolean; error?: string };

  /**
   * The REAL bridge, talking to the real gateway over the test socket: every
   * request it makes is a real RPC, and a refusal reaches the bridge as the
   * error the gateway answered.
   */
  function bridgeOn(
    ws: Awaited<ReturnType<typeof startServerWithClient>>["ws"],
    outcomes: RpcOutcome[],
    connection = createAcpConnection(),
  ) {
    const gateway = {
      request: async (method: string, params?: unknown) => {
        const res = await rpcReq(ws, method, params);
        outcomes.push({ method, ok: res.ok, error: res.error?.message });
        if (!res.ok) {
          throw new Error(res.error?.message ?? `${method} failed`);
        }
        return res.payload;
      },
    } as unknown as GatewayClient;
    const bridge = new AcpGatewayAgent(connection, gateway, { sessionStore: createInMemorySessionStore() });
    // The gateway's events reach the bridge as they do from `GatewayClient`:
    // each frame handed over as it is read, while an answer settles a promise.
    ws.on("message", (data) => {
      const frame = JSON.parse(rawDataToString(data)) as EventFrame;
      if (frame.type === "event") {
        void bridge.handleGatewayEvent(frame);
      }
    });
    return bridge;
  }

  test("a new session whose client names no key gets its first prompt's reply and stop reason", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);
      const sessionDir = await createSessionDir();
      await writeMainSessionStore();
      // The run goes the way the embedded runner takes it: under the key the
      // gateway handed the reply pipeline, streaming its text and ending.
      const runKeys: string[] = [];
      mockGetReplyFromConfigOnce(async (ctx, opts) => {
        const runId = opts?.runId ?? "";
        const sessionKey = String(ctx.SessionKey);
        runKeys.push(sessionKey);
        registerAgentRunContext(runId, { sessionKey });
        opts?.onAgentRunStart?.(runId);
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: Date.now() } });
        emitAgentEvent({ runId, stream: "assistant", data: { text: "pong", delta: "pong" } });
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "end", endedAt: Date.now() } });
        return undefined;
      });

      const outcomes: RpcOutcome[] = [];
      const connection = createAcpConnection();
      const bridge = bridgeOn(ws, outcomes, connection);
      // No `_meta.sessionKey` and no `--session`: the bridge picks the key.
      const { sessionId } = await bridge.newSession({ cwd: sessionDir, mcpServers: [] });
      const prompted = bridge.prompt({
        sessionId,
        prompt: [{ type: "text", text: "Reply with the single word: pong." }],
      });

      // Before the fix the bridge waited on `acp-bridge:<uuid>` while the run's
      // events named `agent:main:acp-bridge:<uuid>`, and this never settled.
      const settled = await Promise.race([
        prompted,
        new Promise<"still pending">((resolve) => setTimeout(() => resolve("still pending"), 5_000)),
      ]);
      if (settled === "still pending") {
        await bridge.cancel({ sessionId });
      }
      expect(settled).toEqual({ stopReason: "end_turn" });
      expect(runKeys).toEqual([expect.stringMatching(/^agent:main:acp-bridge:[0-9a-f-]{36}$/)]);
      expect(connection.__sessionUpdateMock).toHaveBeenCalledWith({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } },
      });
    });
  });

  test("a new session whose client names no key is accepted by chat.send", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);
      const sessionDir = await createSessionDir();
      await writeMainSessionStore();
      mockGetReplyFromConfigOnce(async () => undefined);

      const outcomes: RpcOutcome[] = [];
      const bridge = bridgeOn(ws, outcomes);
      // No `_meta.sessionKey` and no `--session`: the bridge picks the key.
      const { sessionId } = await bridge.newSession({ cwd: sessionDir, mcpServers: [] });
      const prompted = bridge.prompt({ sessionId, prompt: [{ type: "text", text: "hello" }] });
      prompted.catch(() => {});

      await vi.waitFor(() => {
        expect(outcomes.map((outcome) => outcome.method)).toContain("chat.send");
      }, FAST_WAIT_OPTS);
      // Before #771 the bridge's `acp:<uuid>` sat in the coding harness's key
      // space, and the gateway refused it: "chat.send unavailable ACP session".
      expect(outcomes.find((outcome) => outcome.method === "chat.send")).toEqual({
        method: "chat.send",
        ok: true,
        error: undefined,
      });

      // No agent run here, so the final is chat.send's own frame, which names
      // the key the bridge sent rather than the canonical one.
      await expect(prompted).resolves.toEqual({ stopReason: "end_turn" });
    });
  });

  test("a first prompt stopped by the client stops the run it started", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);
      const sessionDir = await createSessionDir();
      await writeMainSessionStore();
      let runAborted = false;
      let runStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        runStarted = resolve;
      });
      mockGetReplyFromConfigOnce(async (ctx, opts) => {
        const runId = opts?.runId ?? "";
        registerAgentRunContext(runId, { sessionKey: String(ctx.SessionKey) });
        opts?.onAgentRunStart?.(runId);
        emitAgentEvent({ runId, stream: "lifecycle", data: { phase: "start", startedAt: Date.now() } });
        runStarted();
        await new Promise<void>((resolve) => {
          opts?.abortSignal?.addEventListener(
            "abort",
            () => {
              runAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return undefined;
      });

      const outcomes: RpcOutcome[] = [];
      const bridge = bridgeOn(ws, outcomes);
      const { sessionId } = await bridge.newSession({ cwd: sessionDir, mcpServers: [] });
      const prompted = bridge.prompt({ sessionId, prompt: [{ type: "text", text: "take your time" }] });
      await started;
      await vi.waitFor(() => {
        expect(outcomes.map((outcome) => outcome.method)).toContain("chat.send");
      }, FAST_WAIT_OPTS);

      // By now the bridge has adopted the canonical key the answer named, but
      // the gateway holds this run under the key chat.send was given.
      await bridge.cancel({ sessionId });
      await expect(prompted).resolves.toEqual({ stopReason: "cancelled" });
      expect(outcomes.find((outcome) => outcome.method === "chat.abort")).toEqual({
        method: "chat.abort",
        ok: true,
        error: undefined,
      });
      await vi.waitFor(() => {
        expect(runAborted).toBe(true);
      }, FAST_WAIT_OPTS);
    });
  });

  test("a harness child key with no ACP runtime behind it is still refused", async () => {
    await withGatewayChatHarness(async ({ ws, createSessionDir }) => {
      await connectOk(ws);
      await createSessionDir();
      await writeMainSessionStore();

      // The other side of the same gate: the bridge moved out of the harness's
      // key space; the gate itself did not loosen.
      const sendRes = await rpcReq(ws, "chat.send", {
        sessionKey: `agent:main:acp:${randomUUID()}`,
        message: "hello",
        idempotencyKey: "idem-acp-child",
      });
      expect(sendRes.ok).toBe(false);
      expect(sendRes.error?.message).toBe("chat.send unavailable ACP session");
    });
  });
});
