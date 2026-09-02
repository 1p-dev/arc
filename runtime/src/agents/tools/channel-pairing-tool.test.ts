import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const gatewayMocks = {
  callGatewayTool: vi.fn(),
  readGatewayCallOptions: vi.fn(() => ({})),
};

let createChannelPairingTool: typeof import("./channel-pairing-tool.js").createChannelPairingTool;

describe("channel_pairing tool", () => {
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock("./gateway.js", () => ({
      callGatewayTool: gatewayMocks.callGatewayTool,
      readGatewayCallOptions: gatewayMocks.readGatewayCallOptions,
    }));
    ({ createChannelPairingTool } = await import("./channel-pairing-tool.js"));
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
    expect(createChannelPairingTool().ownerOnly).toBe(true);
  });

  it("lists pending requests for one channel account", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ requests: [] });

    await createChannelPairingTool().execute("call-1", {
      action: "list",
      channel: "slack",
      accountId: "support",
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "channel.pair.list",
      {},
      {
        channel: "slack",
        accountId: "support",
      },
    );
  });

  it("approves the exact pending code without channel credentials", async () => {
    gatewayMocks.callGatewayTool.mockResolvedValue({ id: "sender-1" });

    await createChannelPairingTool().execute("call-1", {
      action: "approve",
      channel: "slack",
      code: "ABCD2345",
    });

    expect(gatewayMocks.callGatewayTool).toHaveBeenCalledWith(
      "channel.pair.approve",
      {},
      {
        channel: "slack",
        code: "ABCD2345",
      },
    );
  });

  it("requires a code for approval", async () => {
    await expect(
      createChannelPairingTool().execute("call-1", {
        action: "approve",
        channel: "slack",
      }),
    ).rejects.toThrow("code required");
    expect(gatewayMocks.callGatewayTool).not.toHaveBeenCalled();
  });
});
