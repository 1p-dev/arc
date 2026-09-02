import { beforeEach, describe, expect, it, vi } from "vitest";

const pairingMocks = vi.hoisted(() => ({
  resolvePairingChannel: vi.fn((channel: string) => channel),
  listChannelPairingRequests: vi.fn(),
  approveChannelPairingCode: vi.fn(),
  notifyPairingApproved: vi.fn(),
}));

vi.mock("../../channels/plugins/pairing.js", () => ({
  resolvePairingChannel: pairingMocks.resolvePairingChannel,
  notifyPairingApproved: pairingMocks.notifyPairingApproved,
}));

vi.mock("../../pairing/pairing-store.js", () => ({
  listChannelPairingRequests: pairingMocks.listChannelPairingRequests,
  approveChannelPairingCode: pairingMocks.approveChannelPairingCode,
}));

import { channelPairingHandlers } from "./channel-pairing.js";

async function callHandler(
  method: keyof typeof channelPairingHandlers,
  params: Record<string, unknown>,
) {
  const respond = vi.fn();
  await channelPairingHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { id: "request-1", type: "req", method },
    isWebchatConnect: () => false,
  });
  return respond;
}

describe("channel pairing gateway methods", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pairingMocks.resolvePairingChannel.mockImplementation((channel: string) => channel);
  });

  it("lists requests within the selected account", async () => {
    pairingMocks.listChannelPairingRequests.mockResolvedValue([
      {
        id: "sender-1",
        code: "ABCD2345",
        createdAt: "2026-08-09T00:00:00.000Z",
        lastSeenAt: "2026-08-09T00:00:00.000Z",
        meta: { accountId: "support", internalNote: "must not leave the gateway" },
      },
    ]);

    const respond = await callHandler("channel.pair.list", {
      channel: "slack",
      accountId: "support",
    });

    expect(pairingMocks.listChannelPairingRequests).toHaveBeenCalledWith(
      "slack",
      process.env,
      "support",
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      {
        channel: "slack",
        accountId: "support",
        requests: [
          {
            id: "sender-1",
            code: "ABCD2345",
            createdAt: "2026-08-09T00:00:00.000Z",
            lastSeenAt: "2026-08-09T00:00:00.000Z",
            accountId: "support",
          },
        ],
      },
      undefined,
    );
  });

  it("returns the approved entry account without exposing store metadata", async () => {
    pairingMocks.approveChannelPairingCode.mockResolvedValue({
      id: "sender-1",
      entry: {
        id: "sender-1",
        code: "ABCD2345",
        createdAt: "2026-08-09T00:00:00.000Z",
        lastSeenAt: "2026-08-09T00:00:00.000Z",
        meta: { accountId: "support", internalNote: "must not leave the gateway" },
      },
    });

    const respond = await callHandler("channel.pair.approve", {
      channel: "slack",
      code: "ABCD2345",
    });

    expect(pairingMocks.approveChannelPairingCode).toHaveBeenCalledWith({
      channel: "slack",
      accountId: undefined,
      code: "ABCD2345",
    });
    expect(pairingMocks.notifyPairingApproved).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      { channel: "slack", accountId: "support", id: "sender-1" },
      undefined,
    );
  });

  it("returns a bounded error when the code is not pending", async () => {
    pairingMocks.approveChannelPairingCode.mockResolvedValue(null);

    const respond = await callHandler("channel.pair.approve", {
      channel: "slack",
      code: "ABCD2345",
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("No pending slack") }),
    );
  });

  it("rejects incomplete approval parameters before store access", async () => {
    const respond = await callHandler("channel.pair.approve", { channel: "slack" });

    expect(pairingMocks.approveChannelPairingCode).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("invalid channel.pair.approve") }),
    );
  });
});
