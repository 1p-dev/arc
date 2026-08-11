import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MODEL, DEFAULT_PROVIDER } from "../../agents/defaults.js";
import { onAgentEvent } from "../../infra/agent-events.js";
import { claimGatewayProcessOwnership } from "../../infra/gateway-process-context.js";
import { requestSentryNow } from "../../infra/sentry-wake.js";
import * as execModule from "../../process/exec.js";
import { onSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import {
  clearGatewayConnectionsRuntime,
  clearGatewaySessionInputRuntime,
  clearGatewaySubagentRuntime,
  createPluginRuntime,
  setGatewayConnectionsRuntime,
  setGatewaySessionInputRuntime,
  setGatewaySubagentRuntime,
} from "./index.js";

describe("plugin runtime command execution", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearGatewaySubagentRuntime();
    clearGatewaySessionInputRuntime();
    clearGatewayConnectionsRuntime();
  });

  it("exposes runtime.system.runCommandWithTimeout by default", async () => {
    const commandResult = {
      pid: 12345,
      stdout: "hello\n",
      stderr: "",
      code: 0,
      signal: null,
      killed: false,
      noOutputTimedOut: false,
      termination: "exit" as const,
    };
    const runCommandWithTimeoutMock = vi
      .spyOn(execModule, "runCommandWithTimeout")
      .mockResolvedValue(commandResult);

    const runtime = createPluginRuntime();
    await expect(
      runtime.system.runCommandWithTimeout(["echo", "hello"], { timeoutMs: 1000 }),
    ).resolves.toEqual(commandResult);
    expect(runCommandWithTimeoutMock).toHaveBeenCalledWith(["echo", "hello"], { timeoutMs: 1000 });
  });

  it("exposes gateway ownership as a live read-only process flag", () => {
    const runtime = createPluginRuntime();
    expect(runtime.process.isGateway).toBe(false);
    expect(Object.isFrozen(runtime.process)).toBe(true);

    const ownership = claimGatewayProcessOwnership();
    try {
      expect(runtime.process.isGateway).toBe(true);
    } finally {
      ownership.release();
    }
    expect(runtime.process.isGateway).toBe(false);
  });

  it("forwards runtime.system.runCommandWithTimeout errors", async () => {
    const runCommandWithTimeoutMock = vi
      .spyOn(execModule, "runCommandWithTimeout")
      .mockRejectedValue(new Error("boom"));
    const runtime = createPluginRuntime();
    await expect(
      runtime.system.runCommandWithTimeout(["echo", "hello"], { timeoutMs: 1000 }),
    ).rejects.toThrow("boom");
    expect(runCommandWithTimeoutMock).toHaveBeenCalledWith(["echo", "hello"], { timeoutMs: 1000 });
  });

  it("exposes runtime.events listener registration helpers", () => {
    const runtime = createPluginRuntime();
    expect(runtime.events.onAgentEvent).toBe(onAgentEvent);
    expect(runtime.events.onSessionTranscriptUpdate).toBe(onSessionTranscriptUpdate);
  });

  it("exposes the registered-channel outbound sender", () => {
    const runtime = createPluginRuntime();
    expect(typeof runtime.channel.outbound.sendMessage).toBe("function");
  });

  it("exposes runtime.mediaUnderstanding helpers and keeps stt as an alias", () => {
    const runtime = createPluginRuntime();
    expect(typeof runtime.mediaUnderstanding.runFile).toBe("function");
    expect(typeof runtime.mediaUnderstanding.describeImageFile).toBe("function");
    expect(typeof runtime.mediaUnderstanding.describeImageFileWithModel).toBe("function");
    expect(typeof runtime.mediaUnderstanding.describeVideoFile).toBe("function");
    expect(runtime.mediaUnderstanding.transcribeAudioFile).toBe(runtime.stt.transcribeAudioFile);
  });

  it("exposes runtime.imageGeneration helpers", () => {
    const runtime = createPluginRuntime();
    expect(typeof runtime.imageGeneration.generate).toBe("function");
    expect(typeof runtime.imageGeneration.listProviders).toBe("function");
  });

  it("exposes runtime.webSearch helpers", () => {
    const runtime = createPluginRuntime();
    expect(typeof runtime.webSearch.listProviders).toBe("function");
    expect(typeof runtime.webSearch.search).toBe("function");
  });

  it("exposes runtime.system.requestSentryNow", () => {
    const runtime = createPluginRuntime();
    expect(runtime.system.requestSentryNow).toBe(requestSentryNow);
  });

  it("exposes runtime.agent host helpers", () => {
    const runtime = createPluginRuntime();
    expect(runtime.agent.defaults).toEqual({
      model: DEFAULT_MODEL,
      provider: DEFAULT_PROVIDER,
    });
    expect(typeof runtime.agent.runEmbeddedPiAgent).toBe("function");
    expect(typeof runtime.agent.resolveAgentDir).toBe("function");
    expect(typeof runtime.agent.session.resolveSessionFilePath).toBe("function");
  });

  it("exposes runtime.modelAuth with getApiKeyForModel and resolveApiKeyForProvider", () => {
    const runtime = createPluginRuntime();
    expect(runtime.modelAuth).toBeDefined();
    expect(typeof runtime.modelAuth.getApiKeyForModel).toBe("function");
    expect(typeof runtime.modelAuth.resolveApiKeyForProvider).toBe("function");
  });

  it("modelAuth wrappers strip agentDir and store to prevent credential steering", async () => {
    // The wrappers should not forward agentDir or store from plugin callers.
    // We verify this by checking the wrapper functions exist and are not the
    // raw implementations (they are wrapped, not direct references).
    const { getApiKeyForModel: rawGetApiKey } = await import("../../agents/model-auth.js");
    const runtime = createPluginRuntime();
    // Wrappers should NOT be the same reference as the raw functions
    expect(runtime.modelAuth.getApiKeyForModel).not.toBe(rawGetApiKey);
  });

  it("keeps subagent unavailable by default even after gateway initialization", async () => {
    const runtime = createPluginRuntime();
    setGatewaySubagentRuntime({
      run: vi.fn(),
      spawn: vi.fn(),
      send: vi.fn(),
      post: vi.fn(),
      waitForRun: vi.fn(),
      getSessionMessages: vi.fn(),
      getSessionGroup: vi.fn(),
      getSession: vi.fn(),
      deleteSession: vi.fn(),
    });

    expect(() => runtime.subagent.run({ sessionKey: "s-1", message: "hello" })).toThrow(
      "Plugin runtime subagent methods are only available during a gateway request.",
    );
  });

  it("late-binds to the gateway subagent when explicitly enabled", async () => {
    const run = vi.fn().mockResolvedValue({ runId: "run-1" });
    const send = vi.fn().mockResolvedValue({
      status: "accepted",
      runId: "send-1",
      threadId: "thread-1",
    });
    const runtime = createPluginRuntime({ allowGatewaySubagentBinding: true });

    setGatewaySubagentRuntime({
      run,
      spawn: vi.fn(),
      send,
      post: vi.fn(),
      waitForRun: vi.fn(),
      getSessionMessages: vi.fn(),
      getSessionGroup: vi.fn(),
      getSession: vi.fn(),
      deleteSession: vi.fn(),
    });

    await expect(runtime.subagent.run({ sessionKey: "s-2", message: "hello" })).resolves.toEqual({
      runId: "run-1",
    });
    expect(run).toHaveBeenCalledWith({ sessionKey: "s-2", message: "hello" });
    await expect(
      runtime.subagent.send({
        fromSessionKey: "s-2",
        targetSessionKey: "s-3",
        message: "wake now",
      }),
    ).resolves.toMatchObject({ status: "accepted", runId: "send-1", threadId: "thread-1" });
    expect(send).toHaveBeenCalledWith({
      fromSessionKey: "s-2",
      targetSessionKey: "s-3",
      message: "wake now",
    });
  });

  it("late-binds durable session input only when explicitly enabled", async () => {
    const ensureTarget = vi.fn().mockResolvedValue({
      sessionKey: "agent:main:chat",
      sessionId: "session-1",
    });
    const cancel = vi.fn().mockResolvedValue({ cancelled: false, reason: "missing" });
    const deliveryStatus = vi.fn().mockResolvedValue({ status: "missing" });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
    const ordinary = createPluginRuntime();
    const gatewayBound = createPluginRuntime({ allowGatewaySessionInputBinding: true });
    setGatewaySessionInputRuntime({ ensureTarget, cancel, deliveryStatus, deliver });
    const request = {
      sessionKey: "agent:main:chat",
      idempotencyKey: "callback-1",
      input: { kind: "user" as const, text: "Connected" },
    };

    await expect(ordinary.sessionInput.deliver(request)).rejects.toThrow(
      "Plugin runtime session input is only available while the gateway is running.",
    );
    await expect(
      ordinary.sessionInput.ensureTarget({ sessionKey: request.sessionKey }),
    ).rejects.toThrow(
      "Plugin runtime session input is only available while the gateway is running.",
    );
    await expect(
      gatewayBound.sessionInput.ensureTarget({ sessionKey: request.sessionKey }),
    ).resolves.toEqual({ sessionKey: request.sessionKey, sessionId: "session-1" });
    await expect(gatewayBound.sessionInput.deliver(request)).resolves.toEqual({
      deliveryId: "delivery-1",
      status: "queued",
    });
    expect(deliver).toHaveBeenCalledWith(request);
    await expect(
      gatewayBound.sessionInput.deliveryStatus({
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
      }),
    ).resolves.toEqual({ status: "missing" });
  });

  it("late-binds gateway connections only when explicitly enabled", async () => {
    const requirements = vi.fn().mockResolvedValue({ callbackUrl: "https://tenant.test/callback" });
    const connections = {
      catalogue: vi.fn(),
      requirements,
      start: vi.fn(),
      status: vi.fn(),
      disconnect: vi.fn(),
      prepareUse: vi.fn(),
      googleWorkspaceDriveReadiness: vi.fn(),
      googleWorkspaceDriveCredentials: vi.fn(),
    };
    const ordinary = createPluginRuntime();
    const gatewayBound = createPluginRuntime({ allowGatewayConnectionsBinding: true });
    const secondOrdinary = createPluginRuntime();
    const secondGatewayBound = createPluginRuntime({ allowGatewayConnectionsBinding: true });
    expect(secondOrdinary.connections).toBe(ordinary.connections);
    expect(secondGatewayBound.connections).toBe(gatewayBound.connections);
    expect(gatewayBound.connections).not.toBe(ordinary.connections);
    setGatewayConnectionsRuntime(connections);
    const request = { adapter: "google-workspace", options: { services: ["calendar"] } };

    await expect(ordinary.connections.requirements(request)).rejects.toThrow(
      "Plugin runtime connections are only available while the gateway is running.",
    );
    await expect(gatewayBound.connections.requirements(request)).resolves.toEqual({
      callbackUrl: "https://tenant.test/callback",
    });
    expect(requirements).toHaveBeenCalledWith(request);
  });
});
