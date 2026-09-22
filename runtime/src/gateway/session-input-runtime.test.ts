import fs from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  withPluginRuntimeGatewayRequestScope,
  type PluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import {
  A2A_HOSTED_OWNER_PROVENANCE,
  createGatewayBoundSessionInputRuntime,
  deliverA2aHostedOwnerSessionInput,
  deliverA2aPeerSessionInput,
} from "./session-input-runtime.js";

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
  return {
    ensureTarget,
    cancel,
    deliveryStatus,
    deliver,
    deliverWithRunAuthority,
    deliverWithModelOverrideAuthorization,
    runtime: createGatewayBoundSessionInputRuntime({
      ensureTarget,
      cancel,
      deliveryStatus,
      deliver,
      deliverWithRunAuthority,
      deliverWithModelOverrideAuthorization,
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

    for (const position of [constructAt, connectionAt, listenerAt, contextAt, recoveryAt, startAt]) {
      expect(position).toBeGreaterThanOrEqual(0);
    }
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
