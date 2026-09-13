import { describe, expect, it } from "vitest";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { flowTriggerInboundHandling, parseFlowInboundHandling, resolveInboundFlowClaim } from "./inbound-claim.js";

function subscription(overrides: Partial<FlowTriggerSubscription> = {}): FlowTriggerSubscription {
  return {
    id: "sub-1",
    subscriptionId: "sub-1",
    flowName: "support-triage",
    flowPath: "/flows/support-triage/FLOW.md",
    workspaceId: "ws-1",
    type: "event",
    state: "active",
    declaration: {
      type: "event",
      eventType: "channel.message",
      filter: { source: "channel", channel: "telegram", accountId: "default" },
    },
    registeredAt: 0,
    fireCount: 0,
    nextFireAt: null,
    ...overrides,
  };
}

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    channel: "telegram",
    accountId: "default",
    chatId: "telegram:123",
    conversationId: "telegram:123",
    senderId: "user-9",
    messageType: "text",
    text: "book me in",
    ...overrides,
  };
}

describe("flowTriggerInboundHandling", () => {
  it("is observe when the row says nothing, which is what every existing subscription does", () => {
    expect(flowTriggerInboundHandling(subscription())).toBe("observe");
    expect(flowTriggerInboundHandling({})).toBe("observe");
  });

  it("reads handling from the row and from a row nested under its own declaration key", () => {
    expect(
      flowTriggerInboundHandling(
        subscription({ declaration: { handling: "handle", filter: { channel: "telegram" } } }),
      ),
    ).toBe("handle");
    expect(
      flowTriggerInboundHandling(
        subscription({ declaration: { declaration: { handling: "handle" }, filter: { channel: "telegram" } } }),
      ),
    ).toBe("handle");
  });

  it("reads an unrecognised handling value as observe, so a typo never silences an agent", () => {
    expect(flowTriggerInboundHandling(subscription({ declaration: { handling: "own" } }))).toBe("observe");
    expect(parseFlowInboundHandling("HANDLE")).toBe("handle");
    expect(parseFlowInboundHandling(7)).toBeUndefined();
  });
});

describe("resolveInboundFlowClaim", () => {
  const handlingSub = subscription({
    id: "sub-handle",
    flowName: "front-desk",
    declaration: {
      type: "event",
      eventType: "channel.message",
      handling: "handle",
      filter: { source: "channel", channel: "telegram", accountId: "default" },
    },
  });

  it("does not claim when every matching subscription only observes", async () => {
    const claim = await resolveInboundFlowClaim(message(), { subscriptions: [subscription()] });
    expect(claim).toBeNull();
  });

  it("claims when a handling subscription matches", async () => {
    const claim = await resolveInboundFlowClaim(message(), { subscriptions: [handlingSub] });
    expect(claim).toEqual({ subscriptionId: "sub-handle", flowName: "front-desk", workspaceId: "ws-1" });
  });

  it("claims when two flows match and one of them handles", async () => {
    const claim = await resolveInboundFlowClaim(message(), {
      subscriptions: [subscription(), handlingSub],
    });
    expect(claim?.flowName).toBe("front-desk");
  });

  it("does not claim when the handling subscription's filter does not match", async () => {
    expect(await resolveInboundFlowClaim(message({ channel: "slack" }), { subscriptions: [handlingSub] })).toBeNull();
    expect(await resolveInboundFlowClaim(message({ accountId: "other" }), { subscriptions: [handlingSub] })).toBeNull();
  });

  it("ignores a handling subscription that is not active, and one that is not an event trigger", async () => {
    expect(
      await resolveInboundFlowClaim(message(), {
        subscriptions: [{ ...handlingSub, state: "disabled" }],
      }),
    ).toBeNull();
    expect(
      await resolveInboundFlowClaim(message(), {
        subscriptions: [{ ...handlingSub, type: "cron" }],
      }),
    ).toBeNull();
  });

  it("uses the dispatcher's own matcher, so a text filter gates the claim the same way it gates the run", async () => {
    const textFiltered = subscription({
      id: "sub-text",
      flowName: "booking",
      declaration: {
        type: "event",
        eventType: "channel.message",
        handling: "handle",
        filter: { source: "channel", channel: "telegram", textRegex: "^book" },
      },
    });
    expect(await resolveInboundFlowClaim(message(), { subscriptions: [textFiltered] })).not.toBeNull();
    expect(
      await resolveInboundFlowClaim(message({ text: "cancel please" }), { subscriptions: [textFiltered] }),
    ).toBeNull();
  });

  it("sees the email header block the adapter prepends, because the claim canonicalises like the dispatcher", async () => {
    const emailSub = subscription({
      id: "sub-email",
      flowName: "invoices",
      declaration: {
        type: "event",
        eventType: "channel.message",
        handling: "handle",
        filter: { source: "channel", channel: "email", accountId: "support", textRegex: "^please pay" },
      },
    });
    const emailMessage = message({
      channel: "email",
      accountId: "support",
      chatId: "alice@example.com",
      conversationId: "alice@example.com",
      senderId: "alice@example.com",
      text: "Subject: Invoice 42\nFrom: Alice <alice@example.com>\n\nplease pay this",
    });
    // The enrichment lifts the header block out of the text, so the regex is
    // tested against the body the flow will see, not against the headers.
    expect(await resolveInboundFlowClaim(emailMessage, { subscriptions: [emailSub] })).not.toBeNull();
  });
});
