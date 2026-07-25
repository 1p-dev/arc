import { describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "openclaw/plugin-sdk/core";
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
    sessionKey: "agent:main:email:dm:alice@example.com",
  };
}

function fakeRuntime(route: { agentId: string; accountId: string; dropped?: boolean }) {
  const cfg = {
    bindings: [{ agentId: "ali", match: { channel: "email", accountId: "support" } }],
  };
  const finalizeInboundContext = vi.fn((ctx) => ctx);
  const dispatchReplyFromConfig = vi.fn(async () => ({ queuedFinal: false, counts: {} }));
  const resolveAgentRoute = vi.fn(() => ({
    ...route,
    channel: "email",
    sessionKey: `agent:${route.agentId}:email:direct:alice@example.com`,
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
    expect(context.SessionKey).toBe("agent:ali:email:dm:alice@example.com");
    expect(context.AccountId).toBe("support");
    expect(harness.dispatchReplyFromConfig).toHaveBeenCalledOnce();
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
});
