import type { PluginRuntime } from "player-one/plugin-sdk/core";
import { describe, expect, it, vi } from "vitest";
import { emailChannelPlugin } from "../src/channel.js";
import { dispatchAcceptedEmail } from "../src/dispatch.js";
import type { AcceptedInbound } from "../src/inbound/pipeline.js";
import type { NormalisedInboundEmail } from "../src/types.js";

function acceptedOutcome(): AcceptedInbound {
  const message: NormalisedInboundEmail = {
    messageId: "message@example.com",
    threadRoot: "message@example.com",
    inReplyTo: null,
    references: [],
    from: { address: "alice@example.com", name: "Alice" },
    to: [{ address: "support@example.com", name: "Support" }],
    cc: [],
    subject: "Help",
    date: new Date("2026-07-25T10:00:00Z"),
    bodyText: "Please help",
    bodyHtml: null,
    strippedBodyText: "Please help",
    attachments: [],
    headers: {},
    authResults: { spf: "pass", dkim: "pass", dmarc: "pass" },
    raw: { source: "imap", accountId: "support" },
  };
  return {
    outcome: "accept",
    message,
    peer: { kind: "dm", id: "alice@example.com", address: "alice@example.com" },
  };
}

function fakeRuntime(route: { agentId: string; accountId: string; dropped?: boolean }) {
  const cfg = {
    bindings: [{ agentId: "ali", match: { channel: "email", accountId: "support" } }],
  };
  const finalizeInboundContext = vi.fn((ctx) => ctx);
  const dispatchReplyFromConfig = vi.fn(async () => ({ queuedFinal: false, counts: {} }));
  const resolveAgentRoute = vi.fn((input: { accountId?: string | null; peer?: { id?: string } }) => ({
    ...route,
    channel: "email",
    sessionKey: `central:${input.accountId}:${input.peer?.id ?? "unidentified"}`,
    mainSessionKey: `agent:${route.agentId}:main`,
    lastRoutePolicy: "session" as const,
    matchedBy: "binding.account" as const,
  }));
  const runtime = {
    config: { loadConfig: vi.fn(async () => cfg) },
    channel: {
      routing: { resolveAgentRoute },
      reply: {
        finalizeInboundContext,
        dispatchReplyFromConfig,
        withReplyDispatcher: vi.fn(async ({ run }: { run: () => Promise<unknown> }) => run()),
      },
    },
  } as unknown as PluginRuntime;
  return { cfg, runtime, finalizeInboundContext, dispatchReplyFromConfig, resolveAgentRoute };
}

describe("dispatchAcceptedEmail", () => {
  it("routes an inbound email to the agent bound to its account", async () => {
    const harness = fakeRuntime({ agentId: "ali", accountId: "support" });

    await dispatchAcceptedEmail({
      runtime: harness.runtime,
      accountId: "support",
      outcome: acceptedOutcome(),
    });

    expect(harness.resolveAgentRoute).toHaveBeenCalledWith({
      cfg: harness.cfg,
      channel: "email",
      accountId: "support",
      peer: { kind: "direct", id: "alice@example.com" },
    });
    const context = harness.finalizeInboundContext.mock.calls[0]?.[0];
    expect(context.SessionKey).toBe("central:support:alice@example.com");
    expect(context.AccountId).toBe("support");
    expect(harness.dispatchReplyFromConfig).toHaveBeenCalledOnce();
  });

  it("uses the central route key to scope the same sender by receiving account", async () => {
    const first = fakeRuntime({ agentId: "ali", accountId: "support" });
    const second = fakeRuntime({ agentId: "ali", accountId: "billing" });
    await dispatchAcceptedEmail({
      runtime: first.runtime,
      accountId: "support",
      outcome: acceptedOutcome(),
    });
    await dispatchAcceptedEmail({
      runtime: second.runtime,
      accountId: "billing",
      outcome: acceptedOutcome(),
    });
    const firstContext = first.finalizeInboundContext.mock.calls[0]?.[0];
    const secondContext = second.finalizeInboundContext.mock.calls[0]?.[0];
    expect(firstContext.SessionKey).toBe("central:support:alice@example.com");
    expect(secondContext.SessionKey).toBe("central:billing:alice@example.com");
    expect(firstContext.SessionKey).not.toBe(secondContext.SessionKey);
  });

  it("fails closed when a matching binding points at an unavailable agent", async () => {
    const harness = fakeRuntime({ agentId: "main", accountId: "support", dropped: true });

    await expect(
      dispatchAcceptedEmail({
        runtime: harness.runtime,
        accountId: "support",
        outcome: acceptedOutcome(),
      }),
    ).rejects.toThrow("matched binding agent is unavailable");
    expect(harness.dispatchReplyFromConfig).not.toHaveBeenCalled();
  });

  it("sets PlainBody to the stripped reply text while keeping headers on Body and CommandBody", async () => {
    const harness = fakeRuntime({ agentId: "ali", accountId: "support" });
    const outcome = acceptedOutcome();
    outcome.message.bodyText = "1\n\nOn Mon, Bot wrote:\n> Deploy to prod?";
    outcome.message.strippedBodyText = "1";

    await dispatchAcceptedEmail({
      runtime: harness.runtime,
      accountId: "support",
      outcome,
    });

    const context = harness.finalizeInboundContext.mock.calls[0]?.[0];
    expect(context.PlainBody).toBe("1");
    expect(context.RawBody).toBe("1\n\nOn Mon, Bot wrote:\n> Deploy to prod?");
    expect(context.CommandBody).toContain("Subject: Help");
    expect(context.CommandBody).toContain("\n\n1");
  });
});

describe("emailChannelPlugin.messaging.normalizeTarget", () => {
  const normalize = emailChannelPlugin.messaging.normalizeTarget!;

  it("strips email: prefix, extracts angle-bracket addresses, and lowercases single addresses", () => {
    expect(normalize("Frank@Example.COM")).toBe("frank@example.com");
    expect(normalize("email:Frank@Example.COM")).toBe("frank@example.com");
    expect(normalize("EMAIL:  Alice <Alice@Example.ORG> ")).toBe("alice@example.org");
    expect(normalize("  ")).toBeUndefined();
  });

  it("preserves multi-recipient lists and saved contact names", () => {
    expect(normalize("Alice <a@example.com>, b@example.com")).toBe("Alice <a@example.com>, b@example.com");
    expect(normalize("Frank")).toBe("Frank");
  });
});
