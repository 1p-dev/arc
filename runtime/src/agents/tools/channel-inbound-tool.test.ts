import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_SCOPE,
  authorizeOperatorScopesForMethod,
  resolveLeastPrivilegeOperatorScopesForMethod,
} from "../../gateway/method-scopes.js";

const gatewayMocks = {
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
};

let createChannelInboundTool: typeof import("./channel-inbound-tool.js").createChannelInboundTool;

describe("channel_inbound tool", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock("./gateway.js", () => ({
      callGatewayTool: gatewayMocks.callGatewayTool,
      readGatewayCallOptions: gatewayMocks.readGatewayCallOptions,
    }));
    ({ createChannelInboundTool } = await import("./channel-inbound-tool.js"));
  });

  afterAll(() => {
    vi.doUnmock("./gateway.js");
    vi.resetModules();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    gatewayMocks.readGatewayCallOptions.mockReturnValue({});
  });

  it("is owner-only", () => {
    expect(createChannelInboundTool().ownerOnly).toBe(true);
  });

  it("reads one account's inbound routing", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ unclaimed: "agent", source: "default" });

    await createChannelInboundTool().execute("call-1", {
      action: "get",
      channel: "telegram",
      accountId: "support",
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "channels.inbound.get",
      {},
      {
        channel: "telegram",
        accountId: "support",
      },
    );
  });

  it("writes unclaimed through config.patch, pinned to the hash it just read", async () => {
    gatewayMocks.callGatewayTool.mockImplementation(async (method: string) => {
      if (method === "channels.inbound.get") {
        return { accountId: "support", unclaimed: "agent" };
      }
      if (method === "config.get") {
        return { hash: "hash-1" };
      }
      return { ok: true };
    });

    await createChannelInboundTool().execute("call-1", {
      action: "set",
      channel: "telegram",
      accountId: "support",
      unclaimed: "none",
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "config.patch",
      {},
      {
        raw: JSON.stringify({
          channels: { telegram: { accounts: { support: { inbound: { unclaimed: "none" } } } } },
        }),
        acknowledged_skills_loaded: true,
        baseHash: "hash-1",
      },
    );
  });

  it("resolves the account from the read when the caller did not name one", async () => {
    gatewayMocks.callGatewayTool.mockImplementation(async (method: string) => {
      if (method === "channels.inbound.get") {
        return { accountId: "default", unclaimed: "agent" };
      }
      if (method === "config.get") {
        return { hash: "hash-2" };
      }
      return { ok: true };
    });

    await createChannelInboundTool().execute("call-1", { action: "set", channel: "email", unclaimed: "none" });

    const patchCall = gatewayMocks.callGatewayTool.mock.calls.find(([method]) => method === "config.patch");
    expect(patchCall?.[2]).toMatchObject({
      raw: JSON.stringify({
        channels: { email: { accounts: { default: { inbound: { unclaimed: "none" } } } } },
      }),
    });
  });

  it("refuses an unclaimed value that is neither agent nor none", async () => {
    await expect(
      createChannelInboundTool().execute("call-1", {
        action: "set",
        channel: "telegram",
        unclaimed: "nobody",
      }),
    ).rejects.toThrow(/must be "agent" or "none"/);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("dry-runs the email filters, passing the auth verdicts straight through", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ outcome: "reject", stage: "spf" });

    await createChannelInboundTool().execute("call-1", {
      action: "test_filters",
      accountId: "support",
      from: "alice@customer.com",
      subject: "hello",
      spf: "fail",
      dkim: "pass",
      dmarc: "none",
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "channels.email.filters.test",
      {},
      expect.objectContaining({
        accountId: "support",
        message: expect.objectContaining({
          from: "alice@customer.com",
          subject: "hello",
          spf: "fail",
          dkim: "pass",
          dmarc: "none",
        }),
      }),
    );

    // Owner's in-process loopback (callGatewayTool) asks for the least-privilege
    // scope of the called method: channels.email.filters.test must resolve to
    // operator.admin so the loopback is authorized (F4).
    const method = gatewayMocks.callGatewayTool.mock.calls[0]?.[0] as string;
    const loopbackScopes = resolveLeastPrivilegeOperatorScopesForMethod(method);
    expect(loopbackScopes).toEqual([ADMIN_SCOPE]);
    expect(authorizeOperatorScopesForMethod(method, loopbackScopes)).toEqual({ allowed: true });
  });

  it("refuses a filter dry run on a channel that has no filter block", async () => {
    await expect(
      createChannelInboundTool().execute("call-1", {
        action: "test_filters",
        channel: "telegram",
        from: "someone",
      }),
    ).rejects.toThrow(/no filter block/);
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });

  it("rejects an unknown action", async () => {
    await expect(createChannelInboundTool().execute("call-1", { action: "burn", channel: "telegram" })).rejects.toThrow(
      /Unsupported channel inbound action/,
    );
  });
});
