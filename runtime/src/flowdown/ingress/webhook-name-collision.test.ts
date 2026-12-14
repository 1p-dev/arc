import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEndpoint, revokeEndpoint, setEndpointEnabled } from "../../infra/webhook-endpoints.js";
import { setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { assertFlowTriggerActivationReady } from "./trigger-matching.js";

function makeWebhookTrigger(name: string): FlowTriggerSubscription {
  return {
    id: `trig_${name}`,
    subscriptionId: `trig_${name}`,
    workspaceId: "ws-1",
    flowName: "webhook-flow",
    flowPath: "/ws/flows/webhook-flow/FLOW.md",
    type: "event",
    state: "disabled",
    declaration: {
      type: "event",
      eventType: "webhook.fired",
      name,
      filter: { name },
    },
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
  };
}

describe("flow webhook trigger gateway-registry collision guard", () => {
  beforeEach(() => {
    setOrchestrationDbPathForTests(":memory:");
  });

  afterEach(() => {
    setOrchestrationDbPathForTests(null);
  });

  it("refuses activating a webhook trigger that collides with built-in or registry-owned webhooks", () => {
    for (const builtin of ["wake", "agent"]) {
      const sub = makeWebhookTrigger(builtin);
      expect(() =>
        assertFlowTriggerActivationReady({
          subscription: sub,
          state: "active",
          readinessReportId: undefined,
          ingress: undefined,
        }),
      ).toThrow(/webhook_name_collision/);
    }

    const ep = createEndpoint({
      name: "billing-hook",
      kind: "agent_turn",
      target: { agentId: "main" },
      source: "agent",
    });
    const colliding = makeWebhookTrigger("billing-hook");
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: colliding,
        state: "active",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).toThrow(/webhook_name_collision/);

    // A disabled non-revoked registry endpoint still shadows the name on /webhooks/.
    setEndpointEnabled(ep.id, false);
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: colliding,
        state: "active",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).toThrow(/webhook_name_collision/);

    // Once revoked, the name is free again (proceeds past the collision check to build validation).
    revokeEndpoint(ep.id, "explicit");
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: colliding,
        state: "active",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).toThrow(/no_build/);
  });

  it("does not flag non-colliding webhook names", () => {
    expect(() =>
      assertFlowTriggerActivationReady({
        subscription: makeWebhookTrigger("fresh-flow-hook"),
        state: "active",
        readinessReportId: undefined,
        ingress: undefined,
      }),
    ).toThrow(/no_build/);
  });
});
