/**
 * T-1206, path 4: an OpenAI Responses turn on a provider with the WebSocket transport connected to the provider's own
 * host (wss://api.openai.com) with the stored key. On a router account (`openai:via:<adapter>:<prefix>`) that key is
 * the router's client key, so a router account's turn now skips the WebSocket transport and takes the registry
 * stream, which sends it through its router over HTTP. A direct account keeps the WebSocket transport.
 *
 * The REAL attempt runs to its transport choice: the session's creation returns a stand-in session, and the run
 * stops at the prompt-shape wrapper, the first step after the transport is chosen.
 *
 * The WebSocket module is imported INSIDE the cases: a static import would evaluate before the harness below
 * registers its mocks.
 */

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupTempPaths,
  createDefaultEmbeddedSession,
  getHoisted,
  loadRunEmbeddedAttempt,
  resetEmbeddedAttemptHarness,
  testModel,
} from "./attempt.spawn-workspace.test-support.js";

const hoisted = getHoisted();
const STOP = "stopped after the transport was chosen";

// The router's client key, as the run's credential store holds it for a router account.
const STORED_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: test fixture, not a credential

/** The session's creation: a stand-in session, so the attempt goes on to choose its transport. */
const sessionSeam = vi.hoisted(() => ({ createHeadlessAgentSession: vi.fn() }));
vi.mock("../../pi-agent-session.runtime.js", () => ({
  createHeadlessAgentSession: (...args: unknown[]) => sessionSeam.createHeadlessAgentSession(...args),
}));

/** The first wrapper after the transport choice: the run is known to have got there, and stops. */
const shapeSeam = vi.hoisted(() => ({ reached: false }));
vi.mock("../../prompt-shape-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../prompt-shape-log.js")>()),
  wrapStreamFnPromptShapeLog: () => {
    shapeSeam.reached = true;
    throw new Error(STOP);
  },
}));

/**
 * The harness's default session, with what the attempt touches on Pi's agent before it chooses the transport: the
 * reply-time context wraps the steering and follow-up queues and subscribes (reply-time-context.ts).
 */
function standInSession() {
  const session = createDefaultEmbeddedSession();
  Object.assign(session.agent, {
    state: { messages: [], tools: [] },
    steeringQueue: { drain: () => [] },
    followUpQueue: { drain: () => [] },
    subscribe: () => () => {},
  });
  Object.assign(session, {
    getActiveToolNames: () => [],
    subscribe: () => () => {},
  });
  return session;
}

describe("OpenAI WebSocket transport on a router account (T-1206)", () => {
  const tempPaths: string[] = [];

  beforeEach(async () => {
    resetEmbeddedAttemptHarness();
    shapeSeam.reached = false;
    hoisted.resolveSandboxContextMock.mockResolvedValue(null);
    // The transcript the session is opened on is empty, and the provider's auth is configured, so nothing on the
    // way to the session stops the run.
    Object.assign(hoisted.sessionManager, { getEntries: () => [] });
    sessionSeam.createHeadlessAgentSession
      .mockReset()
      .mockImplementation(async () => ({ session: standInSession() }));
    const { createOpenAIWebSocketStreamFn } = await import("../../openai-ws-stream.js");
    vi.mocked(createOpenAIWebSocketStreamFn)
      .mockReset()
      .mockImplementation((() => vi.fn()) as never);
  });

  afterEach(async () => {
    await cleanupTempPaths(tempPaths);
  });

  /** One attempt on an OpenAI Responses model, to its transport choice. */
  async function attemptOn(authProfileId: string) {
    const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-router-ws-workspace-"));
    const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-router-ws-agent-"));
    tempPaths.push(workspaceDir, agentDir);
    const sessionFile = path.join(workspaceDir, "router-ws.jsonl");
    await fs.writeFile(sessionFile, "", "utf8");
    const read = vi.fn(async (_provider: string) => ({ type: "api_key" as const, key: STORED_KEY }));
    const runEmbeddedAttempt = await loadRunEmbeddedAttempt();
    let failure: unknown;
    try {
      await runEmbeddedAttempt({
        sessionId: "router-ws",
        sessionKey: "agent:main:main",
        sessionFile,
        workspaceDir,
        agentDir,
        config: {},
        prompt: "hello",
        timeoutMs: 10_000,
        runId: "run-router-ws",
        // `openai` is a bundled provider whose static capabilities support the WebSocket transport
        // (provider-capabilities.ts), so no capability override is needed.
        provider: "openai",
        modelId: "gpt-test",
        model: { ...testModel, api: "openai-responses", provider: "openai", id: "gpt-test" } as typeof testModel,
        authProfileId,
        authStorage: { read } as never,
        modelRegistry: { modelRuntime: { hasConfiguredAuth: () => true } } as never,
        thinkLevel: "off",
        senderIsOwner: true,
        disableMessageTool: true,
      });
    } catch (error) {
      failure = error;
    }
    // The cleanup after the stop may raise an error of its own; what matters is that the transport was chosen.
    if (!shapeSeam.reached) {
      throw new Error(`the attempt did not reach its transport choice: ${String(failure)}`, { cause: failure });
    }
    const { createOpenAIWebSocketStreamFn } = await import("../../openai-ws-stream.js");
    return { webSocket: vi.mocked(createOpenAIWebSocketStreamFn), read };
  }

  it("takes the WebSocket transport with the stored key on a direct account (the control)", async () => {
    const { webSocket, read } = await attemptOn("openai:default");
    expect(read).toHaveBeenCalledWith("openai");
    expect(webSocket).toHaveBeenCalledTimes(1);
    expect(webSocket.mock.calls[0]?.[0]).toBe(STORED_KEY);
  });

  it("never opens the WebSocket transport on a router account, so its key is not sent to OpenAI's host", async () => {
    const { webSocket, read } = await attemptOn("openai:via:cliproxy:a2");
    expect(webSocket).not.toHaveBeenCalled();
    // The branch's store read is skipped too: the key is never fetched for that transport.
    expect(read).not.toHaveBeenCalled();
  });
});
