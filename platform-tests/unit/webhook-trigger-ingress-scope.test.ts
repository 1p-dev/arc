import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { FlowTriggerSubscription } from "../../runtime/src/flowdown/store/trigger-registry.js";
import { webhookSubscriptionCoveredByIngressExpectation } from "../../runtime/src/flowdown/ingress/webhook-scope.js";
import { tryFireTriggerSubscription } from "../../runtime/src/gateway/player-one-registrations/webhooks/webhookIngress.js";

describe("persistent webhook trigger ingress scope", () => {
  it.each([
    ["provider", { providerId: "github-primary" }],
    ["event type", { eventTypes: ["push"] }],
  ])(
    "does not fire a generic route carrying an unenforceable %s constraint",
    async (_label, scope) => {
      const fireTrigger = vi.fn();
      const handled = await tryFireTriggerSubscription(
        { logger: { warn: vi.fn(), info: vi.fn() } } as never,
        "github-events",
        {} as IncomingMessage,
        {} as ServerResponse,
        {
          getSubscriptions: async () => [subscription({
            eventType: "webhook.fired",
            filter: { name: "github-events", ...scope },
          })],
          fireTrigger: fireTrigger as never,
        },
      );

      expect(handled).toBe(false);
      expect(fireTrigger).not.toHaveBeenCalled();
    },
  );
});

describe("an old-compiled signed webhook trigger (rulings 45 and 46)", () => {
  // The declaration keeps the provider it was compiled with, because the
  // trigger id is hashed over it; the ingress contract reads the ref through
  // the legacy registry, so the trigger still counts as HMAC-signed.
  it.each(["easy", "openclaw", "player-one"])("reads a %s signing ref as HMAC auth", (provider) => {
    expect(
      webhookSubscriptionCoveredByIngressExpectation(
        subscription({
          eventType: "webhook.fired",
          filter: { name: "signed-events" },
          signingSecretRef: { source: "vault", provider, id: "item-1" },
        }),
        { id: "signed", kind: "webhook", name: "signed-events", expectedEventTypes: ["*"], requireAuth: "hmac" },
      ),
    ).toBe(true);
  });

  it("does not read a ref of an unknown provider as HMAC auth", () => {
    expect(
      webhookSubscriptionCoveredByIngressExpectation(
        subscription({
          eventType: "webhook.fired",
          filter: { name: "signed-events" },
          signingSecretRef: { source: "vault", provider: "someone-else", id: "item-1" },
        }),
        { id: "signed", kind: "webhook", name: "signed-events", expectedEventTypes: ["*"], requireAuth: "hmac" },
      ),
    ).toBe(false);
  });
});

function subscription(declaration: Record<string, unknown>): FlowTriggerSubscription {
  return {
    id: "flow_trigger_webhook_scope",
    subscriptionId: "flow_trigger_webhook_scope",
    flowName: "webhook-scope",
    flowPath: "/workspace/flows/webhook-scope/FLOW.md",
    workspaceId: "workspace-1",
    type: "event",
    state: "active",
    declaration,
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
  };
}
