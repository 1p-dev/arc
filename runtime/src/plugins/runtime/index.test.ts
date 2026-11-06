import { beforeEach, describe, expect, it, vi } from "vitest";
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
    const runCommandWithTimeoutMock = vi.spyOn(execModule, "runCommandWithTimeout").mockResolvedValue(commandResult);

    const runtime = createPluginRuntime();
    await expect(runtime.system.runCommandWithTimeout(["echo", "hello"], { timeoutMs: 1000 })).resolves.toEqual(
      commandResult,
    );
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
    await expect(runtime.system.runCommandWithTimeout(["echo", "hello"], { timeoutMs: 1000 })).rejects.toThrow("boom");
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
    // The default model is read when asked (the router's answer), never a
    // constant captured at load; with nothing routed and no provider connected
    // there is none.
    expect("defaults" in runtime.agent).toBe(false);
    expect(typeof runtime.agent.resolveDefaultModelRef).toBe("function");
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

  it("throws the clear unavailable error when no gateway runtime exists in the process", () => {
    const runtime = createPluginRuntime();

    expect(() => runtime.subagent.run({ sessionKey: "s-1", message: "hello" })).toThrow(
      "Plugin runtime subagent methods are only available during a gateway request.",
    );
  });

  it("late-binds the gateway subagent by default, even for runtimes created first (#326)", async () => {
    // Regression for #194/#326: a plugin runtime created without the old
    // allowGatewaySubagentBinding opt-in (any forgotten entry point) must still
    // resolve the runtime subagent once the runtime has registered it.
    const run = vi.fn().mockResolvedValue({ runId: "run-1" });
    const send = vi.fn().mockResolvedValue({
      status: "accepted",
      runId: "send-1",
      threadId: "thread-1",
    });
    const runtime = createPluginRuntime();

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

  it("late-binds durable session input by default once the gateway registers it", async () => {
    const ensureTarget = vi.fn().mockResolvedValue({
      sessionKey: "agent:main:chat",
      sessionId: "session-1",
    });
    const cancel = vi.fn().mockResolvedValue({ cancelled: false, reason: "missing" });
    const deliveryStatus = vi.fn().mockResolvedValue({ status: "missing" });
    const deliver = vi.fn().mockResolvedValue({ deliveryId: "delivery-1", status: "queued" });
    const runtime = createPluginRuntime();
    const request = {
      sessionKey: "agent:main:chat",
      idempotencyKey: "callback-1",
      input: { kind: "user" as const, text: "Connected" },
    };

    await expect(runtime.sessionInput.deliver(request)).rejects.toThrow(
      "Plugin runtime session input is only available while the gateway is running.",
    );

    setGatewaySessionInputRuntime({ ensureTarget, cancel, deliveryStatus, deliver });

    await expect(runtime.sessionInput.ensureTarget({ sessionKey: request.sessionKey })).resolves.toEqual({
      sessionKey: request.sessionKey,
      sessionId: "session-1",
    });
    await expect(runtime.sessionInput.deliver(request)).resolves.toEqual({
      deliveryId: "delivery-1",
      status: "queued",
    });
    expect(deliver).toHaveBeenCalledWith(request);
    await expect(
      runtime.sessionInput.deliveryStatus({
        sessionKey: request.sessionKey,
        idempotencyKey: request.idempotencyKey,
      }),
    ).resolves.toEqual({ status: "missing" });
  });

  it("late-binds gateway connections by default through one shared facade", async () => {
    const requirements = vi.fn().mockResolvedValue({ callbackUrl: "https://tenant.test/callback" });
    const connections = {
      list: vi.fn(),
      catalogue: vi.fn(),
      requirements,
      start: vi.fn(),
      status: vi.fn(),
      disconnect: vi.fn(),
      prepareUse: vi.fn(),
      cloudDriveReadiness: vi.fn(),
      cloudDriveAccessToken: vi.fn(),
      googleWorkspaceDriveCredentials: vi.fn(),
      mailboxAccessToken: vi.fn(),
    };
    const runtime = createPluginRuntime();
    const secondRuntime = createPluginRuntime();
    expect(secondRuntime.connections).toBe(runtime.connections);
    const request = { adapter: "google-workspace", options: { services: ["calendar"] } };

    await expect(runtime.connections.requirements(request)).rejects.toThrow(
      "Plugin runtime connections are only available while the gateway is running.",
    );

    setGatewayConnectionsRuntime(connections);

    await expect(runtime.connections.requirements(request)).resolves.toEqual({
      callbackUrl: "https://tenant.test/callback",
    });
    expect(requirements).toHaveBeenCalledWith(request);
  });
});
