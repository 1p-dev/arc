import { describe, expect, it } from "vitest";

import { flowTriggerSubscriptionCoveredByIngressContract } from "../../runtime/src/flowdown/ingress/trigger-matching.js";
import { parseFlowdownIngressContract } from "../../runtime/src/flowdown/ingress/contract.js";
import type { FlowTriggerSubscription } from "../../runtime/src/flowdown/store/trigger-registry.js";

describe("Flowdown trigger activation contract coverage", () => {
  it("rejects a broad email subscription for a sender-scoped activation report", () => {
    const broad = subscription({
      eventType: "channel.message",
      filter: {
        source: "channel",
        channel: "email",
        accountId: "primary",
        messageType: "text",
      },
    });
    const exact = subscription({
      eventType: "channel.message",
      filter: {
        source: "channel",
        channel: "email",
        accountId: "primary",
        from: ["alice@example.com"],
        messageType: "text",
      },
    });
    const contract = {
      id: "alice-mail",
      kind: "channel" as const,
      channel: "email",
      accountId: "primary",
      senderIds: ["alice@example.com"],
      messageType: "text",
    };

    expect(flowTriggerSubscriptionCoveredByIngressContract(broad, contract)).toBe(false);
    expect(flowTriggerSubscriptionCoveredByIngressContract(exact, contract)).toBe(true);
  });

  it("parses a wildcard sender contract only as the sole entry", () => {
    const base = { id: "any-mail", kind: "channel", channel: "email", accountId: "primary" };
    expect(parseFlowdownIngressContract([{ ...base, senderIds: ["*"] }])).toMatchObject([
      { kind: "channel", senderIds: ["*"] },
    ]);
    expect(() =>
      parseFlowdownIngressContract([{ ...base, senderIds: ["*", "alice@example.com"] }]),
    ).toThrow(/must be the only entry/);
  });

  it("covers wildcard and narrower subscriptions under a wildcard sender contract", () => {
    const contract = {
      id: "any-mail",
      kind: "channel" as const,
      channel: "email",
      accountId: "primary",
      senderIds: ["*"],
      messageType: "text",
    };
    const filterBase = {
      source: "channel",
      channel: "email",
      accountId: "primary",
      messageType: "text",
    };
    const wildcard = subscription({
      eventType: "channel.message",
      filter: { ...filterBase, from: ["*"] },
    });
    const narrower = subscription({
      eventType: "channel.message",
      filter: { ...filterBase, from: ["alice@example.com"] },
    });
    const omitted = subscription({
      eventType: "channel.message",
      filter: filterBase,
    });

    expect(flowTriggerSubscriptionCoveredByIngressContract(wildcard, contract)).toBe(true);
    expect(flowTriggerSubscriptionCoveredByIngressContract(narrower, contract)).toBe(true);
    expect(flowTriggerSubscriptionCoveredByIngressContract(omitted, contract)).toBe(false);
    // An explicit-sender contract never covers a wildcard subscription.
    expect(
      flowTriggerSubscriptionCoveredByIngressContract(wildcard, {
        ...contract,
        senderIds: ["alice@example.com"],
      }),
    ).toBe(false);
  });

  it("accepts provider and event scope only on a provider-backed webhook subscription", () => {
    const contract = {
      id: "github-push",
      kind: "webhook" as const,
      name: "github-events",
      providerId: "github-primary",
      expectedEventTypes: ["push"],
    };
    const unnamed = subscription(
      {
        providerId: "github-primary",
        eventTypes: ["push"],
      },
      "webhook",
    );
    const wrongProvider = subscription(
      {
        name: "github-events",
        providerId: "github-secondary",
        eventTypes: ["push"],
      },
      "webhook",
    );
    const wrongEvent = subscription(
      {
        name: "github-events",
        providerId: "github-primary",
        eventTypes: ["issues"],
      },
      "webhook",
    );
    const exact = subscription(
      {
        name: "github-events",
        providerId: "github-primary",
        eventTypes: ["push"],
      },
      "webhook",
    );

    expect(flowTriggerSubscriptionCoveredByIngressContract(unnamed, contract)).toBe(false);
    expect(flowTriggerSubscriptionCoveredByIngressContract(wrongProvider, contract)).toBe(false);
    expect(flowTriggerSubscriptionCoveredByIngressContract(wrongEvent, contract)).toBe(false);
    expect(flowTriggerSubscriptionCoveredByIngressContract(exact, contract)).toBe(true);
  });

  it("certifies a generic named webhook only for explicit auth and wildcard event scope", () => {
    const generic = subscription(
      {
        eventType: "webhook.fired",
        filter: { name: "generic-events" },
        signingSecretRef: { source: "vault", provider: "player-one", id: "signing-key" },
      },
      "webhook",
    );
    const contract = {
      id: "generic-events",
      kind: "webhook" as const,
      name: "generic-events",
      expectedEventTypes: ["*"],
      requireAuth: "hmac" as const,
    };

    expect(flowTriggerSubscriptionCoveredByIngressContract(generic, contract)).toBe(true);
    expect(
      flowTriggerSubscriptionCoveredByIngressContract(generic, {
        ...contract,
        providerId: "github-primary",
      }),
    ).toBe(false);
    expect(
      flowTriggerSubscriptionCoveredByIngressContract(generic, {
        ...contract,
        expectedEventTypes: ["push"],
      }),
    ).toBe(false);
    expect(
      flowTriggerSubscriptionCoveredByIngressContract(generic, {
        ...contract,
        requireAuth: undefined,
      }),
    ).toBe(false);
  });
});

function subscription(
  declaration: Record<string, unknown>,
  type = "event",
): FlowTriggerSubscription {
  return {
    id: "flow_trigger_test",
    subscriptionId: "flow_trigger_test",
    flowName: "test-flow",
    flowPath: "/workspace/flows/test-flow/FLOW.md",
    workspaceId: "workspace-1",
    type,
    state: "disabled",
    declaration,
    registeredAt: 1,
    fireCount: 0,
    nextFireAt: null,
  };
}
