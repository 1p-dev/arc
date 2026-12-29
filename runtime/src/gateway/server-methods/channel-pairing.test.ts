import { beforeEach, describe, expect, it, vi } from "vitest";

const pairingMocks = vi.hoisted(() => ({
  resolvePairingChannel: vi.fn((channel: string) => channel),
  listChannelPairingRequests: vi.fn(),
  approveChannelPairingCode: vi.fn(),
  notifyPairingApproved: vi.fn(),
  setChannelAllowFromLabel: vi.fn(),
  loadConfig: vi.fn(() => ({})),
  writeConfigFile: vi.fn(async () => undefined),
}));

vi.mock("../../channels/plugins/pairing.js", () => ({
  resolvePairingChannel: pairingMocks.resolvePairingChannel,
  notifyPairingApproved: pairingMocks.notifyPairingApproved,
}));

vi.mock("../../pairing/pairing-store.js", () => ({
  listChannelPairingRequests: pairingMocks.listChannelPairingRequests,
  approveChannelPairingCode: pairingMocks.approveChannelPairingCode,
  setChannelAllowFromLabel: pairingMocks.setChannelAllowFromLabel,
}));

vi.mock("../../config/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/config.js")>();
  return {
    ...actual,
    loadConfig: pairingMocks.loadConfig,
    writeConfigFile: pairingMocks.writeConfigFile,
  };
});

import { appendOwnerAllowFromEntry, channelPairingHandlers } from "./channel-pairing.js";

async function callHandler(
  method: keyof typeof channelPairingHandlers,
  params: Record<string, unknown>,
  client: unknown = null,
) {
  const respond = vi.fn();
  await channelPairingHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: client as never,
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

    expect(pairingMocks.listChannelPairingRequests).toHaveBeenCalledWith("slack", process.env, "support");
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
    expect(respond).toHaveBeenCalledWith(true, { channel: "slack", accountId: "support", id: "sender-1" }, undefined);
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

  it("refuses setAsOwner unless called by a direct operator admin connection on an operator-capable channel", async () => {
    const nonAdminRespond = await callHandler(
      "channel.pair.approve",
      { channel: "telegram", code: "ABCD2345", setAsOwner: true },
      { connect: { role: "operator", client: { id: "player-one-control-ui" }, scopes: ["operator.pairing"] } },
    );
    expect(pairingMocks.approveChannelPairingCode).not.toHaveBeenCalled();
    expect(nonAdminRespond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("operator admin") }),
    );

    const operatorAdminClient = {
      connect: {
        role: "operator",
        client: { id: "player-one-control-ui", mode: "webchat" },
        scopes: ["operator.admin", "operator.pairing"],
      },
    };
    const emailRespond = await callHandler(
      "channel.pair.approve",
      { channel: "email", code: "ABCD2345", setAsOwner: true },
      operatorAdminClient,
    );
    expect(pairingMocks.approveChannelPairingCode).not.toHaveBeenCalled();
    expect(emailRespond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("cannot carry owner authority") }),
    );
  });

  it("adds <channel>:<id> to commands.ownerAllowFrom when approved with setAsOwner by an operator admin", async () => {
    pairingMocks.loadConfig.mockReturnValue({ commands: { ownerAllowFrom: ["discord:99"] } });
    pairingMocks.approveChannelPairingCode.mockResolvedValue({
      id: "4242",
      entry: { id: "4242", code: "ABCD2345", createdAt: "2026-12-24T00:00:00.000Z" },
    });
    const operatorAdminClient = {
      connect: {
        role: "operator",
        client: { id: "player-one-control-ui", mode: "webchat" },
        scopes: ["operator.admin", "operator.pairing"],
      },
    };

    const respond = await callHandler(
      "channel.pair.approve",
      { channel: "telegram", code: "ABCD2345", setAsOwner: true },
      operatorAdminClient,
    );

    expect(pairingMocks.writeConfigFile).toHaveBeenCalledWith(
      { commands: { ownerAllowFrom: ["discord:99", "telegram:4242"] } },
      { writerLabel: "gateway/channel-pairing.approve-owner" },
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      { channel: "telegram", id: "4242", ownerAdded: true, ownerEntry: "telegram:4242" },
      undefined,
    );

    expect(
      appendOwnerAllowFromEntry({ commands: { ownerAllowFrom: ["telegram:4242"] } }, "telegram", "telegram:4242"),
    ).toMatchObject({
      added: false,
      entry: "telegram:4242",
    });
    expect(appendOwnerAllowFromEntry({}, "irc", "nick").added).toBe(false);
    expect(appendOwnerAllowFromEntry({}, "telegram", "*").added).toBe(false);
  });
});
