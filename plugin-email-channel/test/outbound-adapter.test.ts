import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the runtime singleton the adapter reaches for. vi.hoisted keeps the
// shared recorder available inside the (hoisted) vi.mock factory.
const h = vi.hoisted(() => {
  const sent: Array<{ accountId: string; input: any }> = [];
  return {
    sent,
    runtime: {
      send: async (accountId: string, input: any) => {
        sent.push({ accountId, input });
        return { messageId: "<abc@example.com>", smtp: {} };
      },
      startAccount: async () => {},
      sessionKeyForOutbound: (_accountId: string, addr: string) => `agent:main:email:dm:${addr}`,
      listAccountIds: () => ["default"],
    },
  };
});

vi.mock("../src/channel.js", () => ({
  getEmailChannelRuntime: () => h.runtime,
}));

const { emailOutbound } = await import("../src/outbound-adapter.js");

function send(ctx: Record<string, unknown>): Promise<any> {
  // sendText is attached by createAttachedChannelResultAdapter.
  return (emailOutbound as unknown as { sendText: (c: any) => Promise<any> }).sendText({
    accountId: "default",
    ...ctx,
  });
}

describe("emailOutbound.sendText optional fields", () => {
  beforeEach(() => {
    h.sent.length = 0;
  });

  it("maps subject + cc + bcc through to the SMTP send input", async () => {
    const res = await send({
      to: "a@example.com",
      text: "Hi there\nbody line",
      subject: "Quarterly numbers",
      cc: "c@example.com, C Two <c2@example.com>",
      bcc: "b@example.com",
    });
    expect(res.messageId).toBe("<abc@example.com>");
    const { input } = h.sent[0]!;
    expect(input.to).toEqual([{ address: "a@example.com" }]);
    expect(input.subject).toBe("Quarterly numbers");
    expect(input.cc).toEqual([{ address: "c@example.com" }, { address: "c2@example.com", name: "C Two" }]);
    expect(input.bcc).toEqual([{ address: "b@example.com" }]);
    expect(input.body).toBe("Hi there\nbody line");
    expect(input.sessionKey).toBe("agent:main:email:dm:a@example.com");
  });

  it("omits cc/bcc when not supplied", async () => {
    await send({ to: "a@example.com", text: "Body", subject: "S" });
    expect(h.sent[0]!.input.cc).toBeUndefined();
    expect(h.sent[0]!.input.bcc).toBeUndefined();
  });

  it("derives a subject from the first body line when none given", async () => {
    await send({ to: "a@example.com", text: "First line here\nrest of the body" });
    expect(h.sent[0]!.input.subject).toBe("First line here");
  });

  it("falls back to (no subject) for an empty body", async () => {
    await send({ to: "a@example.com", text: "   \n  " });
    expect(h.sent[0]!.input.subject).toBe("(no subject)");
  });

  it("throws when `to` resolves to no recipients", async () => {
    await expect(send({ to: " , ; ", text: "x" })).rejects.toThrow(/no recipients/);
  });
});
