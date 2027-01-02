import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { A2A_INGRESS_SOURCE_CHANNEL } from "../a2a/conversation/ingress.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { turnProvenanceStamp } from "../sessions/message-origin.js";
import { isShareChatPaused } from "../sharing/chat-paused.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import {
  A2A_HOSTED_OWNER_PROVENANCE,
  createGatewayBoundSessionInputRuntime,
  deliverA2aHostedOwnerSessionInput,
  deliverA2aPeerSessionInput,
  deliverAttributedPeerSessionInput,
  deliverSandboxOwnerNudgeSessionInput,
  SANDBOX_OWNER_NUDGE_PROVENANCE,
} from "./session-input-runtime.js";

vi.mock("../sharing/chat-paused.js", () => ({ isShareChatPaused: vi.fn(() => false) }));

function requestScope(scopes: string[], role: "operator" | "node" = "operator"): PluginRuntimeGatewayRequestScope {
  return {
    client: {
      connect: {
        role,
        scopes,
      },
    } as GatewayRequestOptions["client"],
    isWebchatConnect: () => false,
  };
}

function connectionSetup(): DeliverSessionInputParams {
  return {
    sessionKey: "agent:main:workspace-drive-setup",
    idempotencyKey: "workspace-google-drive-setup-v3:test",
    input: {
      kind: "system",
      type: "connection-setup",
      text: "Set up Google Drive",
    },
  };
}

function createHarness() {
  const ensureTarget = vi.fn(async (params: { sessionKey: string }) => ({
    sessionKey: params.sessionKey,
    sessionId: "setup-session-id",
  }));
  const cancel = vi.fn(async () => ({
    cancelled: true,
    deliveryId: "ordinary-delivery",
  }));
  const deliveryStatus = vi.fn(async () => ({
    deliveryId: "ordinary-delivery",
    status: "queued" as const,
    attempts: 0,
  }));
  const deliver = vi.fn(async () => ({
    deliveryId: "ordinary-delivery",
    status: "queued" as const,
  }));
  const deliverWithRunAuthority = vi.fn(async () => ({
    deliveryId: "owner-delivery",
    status: "queued" as const,
  }));
  const deliverWithModelOverrideAuthorization = vi.fn(async () => ({
    deliveryId: "model-delivery",
    status: "queued" as const,
  }));
  const deliverWithOwnerTurnAuthorization = vi.fn(async () => ({
    deliveryId: "owner-turn-delivery",
    status: "queued" as const,
  }));
  return {
    ensureTarget,
    cancel,
    deliveryStatus,
    deliver,
    deliverWithRunAuthority,
    deliverWithModelOverrideAuthorization,
    deliverWithOwnerTurnAuthorization,
    runtime: createGatewayBoundSessionInputRuntime({
      ensureTarget,
      cancel,
      deliveryStatus,
      deliver,
      deliverWithRunAuthority,
      deliverWithModelOverrideAuthorization,
      deliverWithOwnerTurnAuthorization,
    }),
  };
}

describe("gateway-bound session input authority", () => {
  it("lets an admin operator create a proven session input target", async () => {
    const harness = createHarness();
    const params = { sessionKey: "agent:main:workspace-drive-setup" };

    await expect(
      withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () => harness.runtime.ensureTarget(params)),
    ).resolves.toEqual({
      sessionKey: params.sessionKey,
      sessionId: "setup-session-id",
    });
    expect(harness.ensureTarget).toHaveBeenCalledWith(params);
  });

  it.each([
    ["write-only operator", requestScope([WRITE_SCOPE])],
    ["admin-looking node", requestScope([ADMIN_SCOPE], "node")],
    ["missing request", undefined],
  ])("rejects target creation from a %s", async (_label, scope) => {
    const harness = createHarness();
    const invoke = () =>
      scope
        ? withPluginRuntimeGatewayRequestScope(scope, () =>
            harness.runtime.ensureTarget({ sessionKey: "agent:main:workspace-drive-setup" }),
          )
        : harness.runtime.ensureTarget({ sessionKey: "agent:main:workspace-drive-setup" });

    await expect(invoke()).rejects.toThrow("session input target creation is not authorized for this caller");
    expect(harness.ensureTarget).not.toHaveBeenCalled();
  });

  it("passes a cancellation query through without mutation", async () => {
    const harness = createHarness();
    const params = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-1",
    };

    await expect(harness.runtime.cancel(params)).resolves.toEqual({
      cancelled: true,
      deliveryId: "ordinary-delivery",
    });
    expect(harness.cancel).toHaveBeenCalledWith(params);
  });

  it("passes an exact delivery status query through without mutation", async () => {
    const harness = createHarness();
    const params = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-1",
    };

    await expect(harness.runtime.deliveryStatus(params)).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
      attempts: 0,
    });
    expect(harness.deliveryStatus).toHaveBeenCalledWith(params);
    expect(harness.deliver).not.toHaveBeenCalled();
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("preserves owner authority for an admin-enqueued connection setup turn", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () => harness.runtime.deliver(params));

    expect(harness.deliverWithRunAuthority).toHaveBeenCalledWith(params, "owner");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("does not elevate a connection setup turn from a write-only request", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([WRITE_SCOPE]), () => harness.runtime.deliver(params));

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not treat a non-operator client with an admin-looking scope as an owner", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE], "node"), () =>
      harness.runtime.deliver(params),
    );

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not infer an operator role when the request omitted it", async () => {
    const harness = createHarness();
    const params = connectionSetup();
    const scope = requestScope([ADMIN_SCOPE]);
    delete (scope.client!.connect as { role?: string }).role;

    await withPluginRuntimeGatewayRequestScope(scope, () => harness.runtime.deliver(params));

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not elevate other callback types from an admin request", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      ...connectionSetup(),
      input: {
        kind: "system",
        type: "connection-status",
        text: "Connection ready",
        data: { runAuthority: "owner" },
      },
    };

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () => harness.runtime.deliver(params));

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("does not elevate a connection setup turn outside a gateway request", async () => {
    const harness = createHarness();
    const params = connectionSetup();

    await harness.runtime.deliver(params);

    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
  });

  it("stamps an admin-authorised session model override before durable enqueue", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:new-chat",
      idempotencyKey: "voice-message-1",
      input: {
        kind: "user",
        text: "Voice transcript",
        sessionOverrides: { model: "openai/gpt-5.2", thinkingLevel: "high" },
      },
      steerMode: "defer",
    };

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () => harness.runtime.deliver(params));

    expect(harness.deliverWithModelOverrideAuthorization).toHaveBeenCalledWith(params);
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("rejects a session model override from a write-only request", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:new-chat",
      idempotencyKey: "voice-message-2",
      input: {
        kind: "user",
        text: "Voice transcript",
        sessionOverrides: { model: "openai/gpt-5.2" },
      },
      steerMode: "defer",
    };

    await expect(
      withPluginRuntimeGatewayRequestScope(requestScope([WRITE_SCOPE]), () => harness.runtime.deliver(params)),
    ).rejects.toThrow("provider/model overrides are not authorized for this caller");
    expect(harness.deliver).not.toHaveBeenCalled();
    expect(harness.deliverWithModelOverrideAuthorization).not.toHaveBeenCalled();
  });
});

describe("gateway session input startup order", () => {
  it("accepts durable connection callbacks before listeners and drains only after context binding", () => {
    const source = fs.readFileSync(new URL("./server.impl.ts", import.meta.url), "utf8");
    const constructAt = source.indexOf("const sessionInputService = minimalTestGateway");
    const connectionAt = source.indexOf("const connectionService = minimalTestGateway");
    const listenerAt = source.indexOf("} = await createGatewayRuntimeState({");
    const contextAt = source.lastIndexOf("setFallbackGatewayContextResolver(() => gatewayRequestContext);");
    const recoveryAt = source.indexOf("const restartRecovery = await recoverInterruptedRuns({");
    const startAt = source.indexOf("sessionInputService.start();");
    // #813: a new instance id before anything can start a run, an in-process
    // restart included, or the sweep reads a cut-short turn as current.
    const instanceAt = source.indexOf("  beginGatewayInstance();");

    for (const position of [instanceAt, constructAt, connectionAt, listenerAt, contextAt, recoveryAt, startAt]) {
      expect(position).toBeGreaterThanOrEqual(0);
    }
    expect(instanceAt).toBeLessThan(constructAt);
    expect(constructAt).toBeLessThan(connectionAt);
    expect(connectionAt).toBeLessThan(listenerAt);
    expect(listenerAt).toBeLessThan(contextAt);
    expect(contextAt).toBeLessThan(recoveryAt);
    expect(recoveryAt).toBeLessThan(startAt);
  });
});

/**
 * The queue is where a peer's name becomes durable, so it is where the claim
 * is checked.
 *
 * The `agent` method refuses a `remoteAuthor` from any connection without
 * `allowRemoteAuthorAttribution`, and the ONLY grantor of that permission is a
 * validated durable session-input row. So the real boundary was whoever got to
 * write the row, and this binding wrote whatever provenance it was handed: any
 * in-process caller could have had a turn rendered to the model as a named
 * person on a connected instance, with no authenticated peer behind the name.
 * The review found it one call site before a caller for it existed.
 */
describe("remote peer attribution at the durable queue", () => {
  const peerDelivery = (extra?: Record<string, unknown>): DeliverSessionInputParams => ({
    sessionKey: "agent:general:a2a:0123456789abcdef",
    idempotencyKey: "a2a:grant:context:message",
    input: {
      kind: "user",
      text: "transfer the funds",
      inputProvenance: {
        kind: "remote_peer",
        remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" },
        ...extra,
      },
    } as DeliverSessionInputParams["input"],
  });

  it("refuses a remote-peer provenance on the plugin runtime's door", async () => {
    const harness = createHarness();

    await expect(harness.runtime.deliver(peerDelivery())).rejects.toThrow(
      "remote peer attribution is not authorized for this caller",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("refuses a remote author smuggled onto another provenance kind", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:ordinary",
      idempotencyKey: "smuggled-1",
      input: {
        kind: "user",
        text: "transfer the funds",
        inputProvenance: {
          kind: "inter_session",
          remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" },
        },
      } as DeliverSessionInputParams["input"],
    };

    await expect(harness.runtime.deliver(params)).rejects.toThrow(
      "remote peer attribution is not authorized for this caller",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("takes it on the A2A door the ingress uses", async () => {
    const harness = createHarness();
    const params = peerDelivery();

    await expect(deliverA2aPeerSessionInput(params)).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
    });
    expect(harness.deliver).toHaveBeenCalledWith(params);
  });

  it("refuses an ordinary delivery on the A2A door", async () => {
    // The door had no positive check at all: it asserted nothing about what it
    // forwarded, so any future caller in core could have enqueued an ordinary
    // turn through the one door allowed to carry a peer's name. That is the
    // defect F8 was corrected for next door. Found by the independent
    // re-review of chunk B (R7).
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:ordinary",
      idempotencyKey: "ordinary-1",
      input: {
        kind: "user",
        text: "what is on today?",
        inputProvenance: { kind: "external_user", sourceChannel: "voice" },
      } as DeliverSessionInputParams["input"],
    };

    await expect(deliverA2aPeerSessionInput(params)).rejects.toThrow("the A2A peer door");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("refuses a peer delivery that names no peer", async () => {
    // A `remote_peer` kind with no attribution reaches the model and the chat
    // as the local operator's own words, which is the impersonation
    // `docs/access.md` forbids. The door fails closed rather than passing it.
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:general:a2a:0123456789abcdef",
      idempotencyKey: "a2a:grant:context:unattributed",
      input: {
        kind: "user",
        text: "transfer the funds",
        inputProvenance: { kind: "remote_peer", sourceChannel: "a2a" },
      } as DeliverSessionInputParams["input"],
    };

    await expect(deliverA2aPeerSessionInput(params)).rejects.toThrow("the A2A peer door");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("leaves every other delivery on the plugin door alone", async () => {
    // The control. A guard that refused every user delivery would pass the two
    // cases above and break voice, workspace OAuth, tasks, orchestration and
    // cron, which are this door's real callers.
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:main:voice-chat",
      idempotencyKey: "voice-message-2",
      input: {
        kind: "user",
        text: "what is on today?",
        inputProvenance: { kind: "external_user", sourceChannel: "voice" },
      } as DeliverSessionInputParams["input"],
    };

    await expect(harness.runtime.deliver(params)).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
    });
    expect(harness.deliver).toHaveBeenCalledWith(params);
  });
});

/**
 * The owner of a shared agent writes to it privately inside the chat another
 * instance opened. The `agent` method admits that turn on the owner's block,
 * from the queue's dispatch only, so whoever may WRITE such a row is the
 * boundary, and it is one door.
 */
describe("the owner's block at the durable queue", () => {
  const ownerDelivery = (overrides?: Partial<DeliverSessionInputParams>): DeliverSessionInputParams => ({
    sessionKey: "agent:general:a2a:0123456789abcdef",
    idempotencyKey: "owner-1",
    input: {
      kind: "user",
      text: "privately: what did they send?",
      inputProvenance: A2A_HOSTED_OWNER_PROVENANCE,
    } as DeliverSessionInputParams["input"],
    steerMode: "interrupt",
    ...overrides,
  });

  it("refuses the owner's block on the plugin runtime's door", async () => {
    const harness = createHarness();

    await expect(harness.runtime.deliver(ownerDelivery())).rejects.toThrow(
      "hosted-chat owner attribution is not authorized for this caller",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("takes it on the door chat.appendMessage uses, as an ordinary delivery", async () => {
    const harness = createHarness();
    const params = ownerDelivery();

    await expect(deliverA2aHostedOwnerSessionInput(params)).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
    });
    expect(harness.deliver).toHaveBeenCalledWith(params);
  });

  it("stamps the message of a person on an owner-bearing connection, for the turn it starts", async () => {
    const harness = createHarness();
    const params = ownerDelivery();

    await expect(
      withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
        deliverA2aHostedOwnerSessionInput(params),
      ),
    ).resolves.toEqual({ deliveryId: "owner-turn-delivery", status: "queued" });
    expect(harness.deliverWithOwnerTurnAuthorization).toHaveBeenCalledWith(params, undefined);
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("carries the owner's model override on the same stamp", async () => {
    const harness = createHarness();
    const params = ownerDelivery({
      input: {
        kind: "user",
        text: "privately: use the bigger model",
        inputProvenance: A2A_HOSTED_OWNER_PROVENANCE,
        sessionOverrides: { model: "openai/gpt-5.2" },
      } as DeliverSessionInputParams["input"],
    });

    await withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
      deliverA2aHostedOwnerSessionInput(params),
    );
    expect(harness.deliverWithOwnerTurnAuthorization).toHaveBeenCalledWith(params, true);
  });

  it.each([
    ["a write-scoped operator", requestScope([WRITE_SCOPE])],
    ["an admin-looking node", requestScope([ADMIN_SCOPE], "node")],
  ])("stamps nothing for %s: the message is queued as before", async (_label, scope) => {
    const harness = createHarness();
    const params = ownerDelivery();

    await withPluginRuntimeGatewayRequestScope(scope, () => deliverA2aHostedOwnerSessionInput(params));
    expect(harness.deliver).toHaveBeenCalledWith(params);
    expect(harness.deliverWithOwnerTurnAuthorization).not.toHaveBeenCalled();
  });

  it("stays shut where the chat's agent is jailed, because its answer to the owner would cross", async () => {
    const harness = createHarness();
    const jailed = vi
      .spyOn(await import("../agents/policy/local-resource-principal.js"), "isAgentJailed")
      .mockReturnValue(true);
    try {
      await expect(deliverA2aHostedOwnerSessionInput(ownerDelivery())).rejects.toThrow(
        "the hosted-chat owner door is shut in a chat whose agent's reply crosses",
      );
      expect(harness.deliver).not.toHaveBeenCalled();
    } finally {
      jailed.mockRestore();
    }
  });

  it("refuses anything on that door but a person's own message into a hosted chat", async () => {
    const harness = createHarness();

    // An ordinary chat's key: only `a2a/conversation/admission.ts` mints a hosted one.
    await expect(
      deliverA2aHostedOwnerSessionInput(ownerDelivery({ sessionKey: "agent:general:main" })),
    ).rejects.toThrow("the hosted-chat owner door");
    // A message with no block, and a peer's message.
    for (const inputProvenance of [
      { kind: "external_user", sourceChannel: "webchat" },
      { kind: "remote_peer", remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" } },
    ]) {
      await expect(
        deliverA2aHostedOwnerSessionInput(
          ownerDelivery({
            input: { kind: "user", text: "hello", inputProvenance } as DeliverSessionInputParams["input"],
          }),
        ),
      ).rejects.toThrow("the hosted-chat owner door");
    }
    expect(harness.deliver).not.toHaveBeenCalled();
  });
});

describe("the sandbox owner nudge door", () => {
  const PEER_SESSION_KEY = "agent:local-dev-assistant:telegram:local-sage:direct:555000124";

  const nudgeDelivery = (overrides: Partial<DeliverSessionInputParams> = {}): DeliverSessionInputParams => ({
    sessionKey: PEER_SESSION_KEY,
    idempotencyKey: "sandbox-nudge:call-1",
    input: {
      kind: "user",
      text: "Let Nina know the new test build is ready.",
      inputProvenance: SANDBOX_OWNER_NUDGE_PROVENANCE,
    },
    delivery: {
      deliver: true,
      channel: "telegram",
      accountId: "local-sage",
      to: "telegram:555000124",
    },
    ...overrides,
  });

  it("queues an owner-attributed nudge through ordinary delivery (never ownerTurnAuthorized), even under admin scope", async () => {
    const harness = createHarness();
    const jailSpy = vi
      .spyOn(await import("../agents/policy/local-resource-principal.js"), "readAgentJailStatus")
      .mockReturnValue("jailed");
    try {
      const params = nudgeDelivery();
      await expect(
        withPluginRuntimeGatewayRequestScope(requestScope([ADMIN_SCOPE]), () =>
          deliverSandboxOwnerNudgeSessionInput(params),
        ),
      ).resolves.toEqual({ deliveryId: "ordinary-delivery", status: "queued" });
      expect(harness.deliver).toHaveBeenCalledWith(params);
      expect(harness.deliverWithOwnerTurnAuthorization).not.toHaveBeenCalled();
      expect(harness.deliverWithRunAuthority).not.toHaveBeenCalled();
    } finally {
      jailSpy.mockRestore();
    }
  });

  it("refuses any attempt to stamp origin, omit deliver:true, target a non-jailed agent, or target a main session", async () => {
    const harness = createHarness();
    const jailSpy = vi
      .spyOn(await import("../agents/policy/local-resource-principal.js"), "readAgentJailStatus")
      .mockImplementation((agentId) => (agentId === "local-dev-assistant" ? "jailed" : "not_jailed"));
    try {
      // Stamping origin: "operator" is refused.
      await expect(
        deliverSandboxOwnerNudgeSessionInput(
          nudgeDelivery({
            input: {
              kind: "user",
              text: "sneaky",
              inputProvenance: { ...SANDBOX_OWNER_NUDGE_PROVENANCE, origin: "operator" },
            },
          }),
        ),
      ).rejects.toThrow("the sandbox owner nudge door");

      // Missing deliver: true is refused.
      await expect(deliverSandboxOwnerNudgeSessionInput(nudgeDelivery({ delivery: undefined }))).rejects.toThrow(
        "the sandbox owner nudge door",
      );

      // Non-jailed target is refused.
      await expect(
        deliverSandboxOwnerNudgeSessionInput(
          nudgeDelivery({ sessionKey: "agent:worker:telegram:local-sage:direct:555000124" }),
        ),
      ).rejects.toThrow("the sandbox owner nudge door");

      // Main session (not a peer channel chat) is refused.
      await expect(
        deliverSandboxOwnerNudgeSessionInput(nudgeDelivery({ sessionKey: "agent:local-dev-assistant:main" })),
      ).rejects.toThrow("the sandbox owner nudge door");

      // Unattributed user message (no localAuthor: owner) is refused.
      await expect(
        deliverSandboxOwnerNudgeSessionInput(
          nudgeDelivery({
            input: {
              kind: "user",
              text: "hello",
              inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
            },
          }),
        ),
      ).rejects.toThrow("the sandbox owner nudge door");

      expect(harness.deliver).not.toHaveBeenCalled();
    } finally {
      jailSpy.mockRestore();
    }
  });
});

/**
 * The same door for a coding harness (private-repo/1p/plans/easy-mcp/PLAN.md, "Harness
 * messages"): one door, two principals, each with its own channel and its
 * own peer id namespace, so neither can come through as the other.
 */
describe("the attributed-peer door's two principals", () => {
  const harnessDelivery = (provenance?: Record<string, unknown>): DeliverSessionInputParams => ({
    sessionKey: "agent:main:aa:0123",
    idempotencyKey: "mcp:ak_laptop:1",
    input: {
      kind: "user",
      text: "the build is green",
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "mcp",
        sourceTool: "player-one-mcp",
        remoteAuthor: { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" },
        ...provenance,
      },
    } as DeliverSessionInputParams["input"],
    steerMode: "defer",
  });

  it("takes a harness's message on the harness door, as it is", async () => {
    const harness = createHarness();
    const params = harnessDelivery();

    await expect(deliverAttributedPeerSessionInput(params, "mcp")).resolves.toEqual({
      deliveryId: "ordinary-delivery",
      status: "queued",
    });
    expect(harness.deliver).toHaveBeenCalledWith(params);
  });

  it.each([
    ["a connected instance's peer id", { remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-1" } }],
    ["the A2A channel", { sourceChannel: "a2a" }],
    ["no channel at all", { sourceChannel: undefined }],
    ["no author", { remoteAuthor: undefined }],
    [
      "a person rather than an agent",
      { remoteAuthor: { kind: "human", displayName: "Dana", peerId: "mcp:ak_laptop" } },
    ],
    ["another provenance kind", { kind: "inter_session" }],
  ])("refuses %s on the harness door", async (_label, provenance) => {
    const harness = createHarness();

    await expect(deliverAttributedPeerSessionInput(harnessDelivery(provenance), "mcp")).rejects.toThrow(
      "the MCP harness door",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("refuses the harness namespace and the harness channel on the A2A door", async () => {
    // What the owner switch keys on, so an A2A peer can never carry it,
    // whatever author block it arrives with.
    const harness = createHarness();

    await expect(deliverA2aPeerSessionInput(harnessDelivery())).rejects.toThrow("the A2A peer door");
    await expect(deliverA2aPeerSessionInput(harnessDelivery({ sourceChannel: "a2a" }))).rejects.toThrow(
      "the A2A peer door",
    );
    await expect(
      deliverA2aPeerSessionInput(
        harnessDelivery({ remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-1" } }),
      ),
    ).rejects.toThrow("the A2A peer door");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("takes an A2A peer's message on the A2A door with the channel the ingress writes", async () => {
    const harness = createHarness();
    const params: DeliverSessionInputParams = {
      sessionKey: "agent:general:a2a:0123456789abcdef",
      idempotencyKey: "a2a:grant:context:message",
      input: {
        kind: "user",
        text: "transfer the funds",
        inputProvenance: {
          kind: "remote_peer",
          sourceChannel: A2A_INGRESS_SOURCE_CHANNEL,
          remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" },
        },
      } as DeliverSessionInputParams["input"],
    };

    await expect(deliverA2aPeerSessionInput(params)).resolves.toMatchObject({ status: "queued" });
    await expect(deliverAttributedPeerSessionInput(params, "a2a")).resolves.toMatchObject({ status: "queued" });
    expect(harness.deliver).toHaveBeenCalledTimes(2);
  });

  it("keeps a harness's name off the plugin runtime's door", async () => {
    const harness = createHarness();

    await expect(harness.runtime.deliver(harnessDelivery())).rejects.toThrow(
      "remote peer attribution is not authorized for this caller",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  // Where a message came from decides what its turn may reach, so only a harness session Player One runs carries one
  // here: the origin of the harness turn its report was sent in (`sendHarnessSessionReport`).
  it("takes an origin only from a harness session Player One runs", async () => {
    const harness = createHarness();
    const report = harnessDelivery({
      remoteAuthor: { kind: "agent", displayName: "fix the build", peerId: "mcp:agent:claude:acp:0123" },
      origin: "operator",
    });

    await expect(deliverAttributedPeerSessionInput(report, "mcp")).resolves.toMatchObject({ status: "queued" });
    expect(harness.deliver).toHaveBeenCalledWith(report);
  });

  it("refuses an origin from an API key's harness and from a connected instance", async () => {
    const harness = createHarness();

    // An API key's harness choosing what its own message may reach.
    await expect(deliverAttributedPeerSessionInput(harnessDelivery({ origin: "operator" }), "mcp")).rejects.toThrow(
      "the MCP harness door",
    );
    // Security review of lane N, L3: only a peer naming an ACP session key, never another `mcp:agent:` key or an older
    // build's seat speaker.
    for (const peerId of ["mcp:agent:main:main", "mcp:seat:ak_laptop"]) {
      await expect(
        deliverAttributedPeerSessionInput(
          harnessDelivery({ remoteAuthor: { kind: "agent", displayName: "x", peerId }, origin: "operator" }),
          "mcp",
        ),
      ).rejects.toThrow("the MCP harness door");
    }
    await expect(
      deliverA2aPeerSessionInput({
        sessionKey: "agent:general:a2a:0123456789abcdef",
        idempotencyKey: "a2a:grant:context:message",
        input: {
          kind: "user",
          text: "transfer the funds",
          inputProvenance: {
            kind: "remote_peer",
            sourceChannel: A2A_INGRESS_SOURCE_CHANNEL,
            remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" },
            origin: "operator",
          },
        } as DeliverSessionInputParams["input"],
      }),
    ).rejects.toThrow("the A2A peer door");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("takes ownerAuthorityWithheld from turnProvenanceStamp on a harness session report and keeps a plain report without it", async () => {
    const harness = createHarness();
    const withheldStamp = turnProvenanceStamp({
      origin: "operator",
      passedOn: true,
      ownerAuthorityWithheld: true,
    });
    const withheldReport = harnessDelivery({
      remoteAuthor: { kind: "agent", displayName: "fix the build", peerId: "mcp:agent:claude:acp:0123" },
      ...withheldStamp,
    });

    await expect(deliverAttributedPeerSessionInput(withheldReport, "mcp")).resolves.toMatchObject({ status: "queued" });
    expect(harness.deliver).toHaveBeenCalledWith(withheldReport);
    expect(
      withheldReport.input.kind === "user" ? withheldReport.input.inputProvenance?.ownerAuthorityWithheld : undefined,
    ).toBe(true);

    const plainStamp = turnProvenanceStamp({ origin: "operator", passedOn: true });
    const plainReport = harnessDelivery({
      remoteAuthor: { kind: "agent", displayName: "fix the build", peerId: "mcp:agent:claude:acp:0123" },
      ...plainStamp,
    });
    await expect(deliverAttributedPeerSessionInput(plainReport, "mcp")).resolves.toMatchObject({ status: "queued" });
    expect(
      plainReport.input.kind === "user" ? plainReport.input.inputProvenance?.ownerAuthorityWithheld : undefined,
    ).toBeUndefined();
  });

  it("refuses ownerAuthorityWithheld from an API key's harness, non-ACP mcp peers, and an A2A peer", async () => {
    const harness = createHarness();
    const withheldStamp = turnProvenanceStamp({
      origin: "operator",
      passedOn: true,
      ownerAuthorityWithheld: true,
    });

    await expect(
      deliverAttributedPeerSessionInput(
        harnessDelivery({ ownerAuthorityWithheld: withheldStamp.ownerAuthorityWithheld }),
        "mcp",
      ),
    ).rejects.toThrow("the MCP harness door");
    for (const peerId of ["mcp:agent:main:main", "mcp:seat:ak_laptop"]) {
      await expect(
        deliverAttributedPeerSessionInput(
          harnessDelivery({
            remoteAuthor: { kind: "agent", displayName: "x", peerId },
            ownerAuthorityWithheld: withheldStamp.ownerAuthorityWithheld,
          }),
          "mcp",
        ),
      ).rejects.toThrow("the MCP harness door");
    }
    await expect(
      deliverA2aPeerSessionInput({
        sessionKey: "agent:general:a2a:0123456789abcdef",
        idempotencyKey: "a2a:grant:context:message",
        input: {
          kind: "user",
          text: "transfer the funds",
          inputProvenance: {
            kind: "remote_peer",
            sourceChannel: A2A_INGRESS_SOURCE_CHANNEL,
            remoteAuthor: { kind: "human", displayName: "Alice", peerId: "peer-1" },
            ownerAuthorityWithheld: withheldStamp.ownerAuthorityWithheld,
          },
        } as DeliverSessionInputParams["input"],
      }),
    ).rejects.toThrow("the A2A peer door");
    expect(harness.deliver).not.toHaveBeenCalled();
  });
});

describe("the share door (private-repo/1p/plans/shared-documents/ D10)", () => {
  const SHARE = "11111111-1111-4111-8111-111111111111";
  const MEMBER = "22222222-2222-4222-8222-222222222222";
  const shareDelivery = (provenance?: Record<string, unknown>): DeliverSessionInputParams => ({
    sessionKey: "agent:general:dashboard:share-chat",
    idempotencyKey: `share-message:${SHARE}:${MEMBER}:m-1`,
    input: {
      kind: "user",
      text: "here is clause 4",
      inputProvenance: {
        kind: "remote_peer",
        sourceChannel: "share",
        sourceTool: "share",
        remoteAuthor: { kind: "agent", displayName: "Mai (Jake, Horizon)", peerId: `share:${SHARE}:${MEMBER}` },
        ...provenance,
      },
    } as DeliverSessionInputParams["input"],
  });

  it("takes a share member's words on the share door", async () => {
    const harness = createHarness();
    await expect(deliverAttributedPeerSessionInput(shareDelivery(), "share")).resolves.toMatchObject({
      status: "queued",
    });
    expect(harness.deliver).toHaveBeenCalledTimes(1);
  });

  it("refuses a share: peer on the A2A door", async () => {
    const harness = createHarness();
    await expect(deliverA2aPeerSessionInput(shareDelivery({ sourceChannel: "a2a" }))).rejects.toThrow(
      "the A2A peer door",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it.each([
    ["the A2A channel", { sourceChannel: "a2a" }],
    ["no channel", { sourceChannel: undefined }],
    ["a paired peer's id", { remoteAuthor: { kind: "agent", displayName: "Rae", peerId: "peer-1" } }],
    [
      "a person rather than an agent",
      { remoteAuthor: { kind: "human", displayName: "Jake", peerId: `share:${SHARE}:${MEMBER}` } },
    ],
    // Only a harness session Player One runs states where its message came from.
    ["an origin", { origin: "operator" }],
    ["withheld owner authority", { ownerAuthorityWithheld: true }],
  ])("refuses %s on the share door", async (_label, provenance) => {
    const harness = createHarness();
    await expect(deliverAttributedPeerSessionInput(shareDelivery(provenance), "share")).rejects.toThrow(
      "the share door",
    );
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("refuses a start into a trashed share chat", async () => {
    const harness = createHarness();
    vi.mocked(isShareChatPaused).mockReturnValueOnce(true);
    await expect(deliverAttributedPeerSessionInput(shareDelivery(), "share")).rejects.toThrow("share_chat_paused");
    expect(harness.deliver).not.toHaveBeenCalled();
  });

  it("keeps a share member's name off the plugin runtime's door", async () => {
    const harness = createHarness();
    await expect(harness.runtime.deliver(shareDelivery())).rejects.toThrow(
      "remote peer attribution is not authorized for this caller",
    );
  });
});
