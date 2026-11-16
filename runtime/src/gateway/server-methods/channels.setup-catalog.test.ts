import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mcpChannelPlugin } from "../../../extensions/mcp/src/channel.js";
import { createA2aTestEnvironment } from "../../a2a/a2a.test-helpers.js";
import type { ChannelPlugin } from "../../channels/plugins/types.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { channelsHandlers } from "./channels.js";

/**
 * The Channels page draws a card for every channel `channels.status` lists in
 * `channelOrder`. The coding-harness channel has nothing an operator sets up,
 * so it is registered, and sends, without ever being offered as a card.
 */

const settable: ChannelPlugin = {
  id: "test-channel",
  meta: { id: "test-channel", label: "Test", selectionLabel: "Test", docsPath: "/channels/test", blurb: "Test" },
  capabilities: { chatTypes: ["direct"] },
  config: { listAccountIds: () => ["default"], resolveAccount: () => ({ enabled: true }) },
};

let env: ReturnType<typeof createA2aTestEnvironment>;

beforeEach(() => {
  env = createA2aTestEnvironment("mcp-setup-catalog-");
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "test-channel", plugin: settable, source: "test" },
      { pluginId: "mcp", plugin: mcpChannelPlugin, source: "test" },
    ]),
  );
});

afterEach(() => {
  setActivePluginRegistry(createTestRegistry());
  env.dispose();
});

describe("channels.status", () => {
  it("offers no setup card for the coding-harness channel, and still offers the others", async () => {
    const respond = vi.fn();
    await channelsHandlers["channels.status"]({
      req: { type: "req", id: "1", method: "channels.status" },
      params: {},
      respond,
      client: null,
      context: { getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }) },
      isWebchatConnect: () => false,
    } as unknown as Parameters<(typeof channelsHandlers)["channels.status"]>[0]);

    expect(respond).toHaveBeenCalledWith(true, expect.anything(), undefined);
    const payload = respond.mock.calls[0]?.[1] as {
      channelOrder: string[];
      channelMeta: Array<{ id: string }>;
    };
    expect(payload.channelOrder).toContain("test-channel");
    expect(payload.channelOrder).not.toContain("mcp");
    expect(payload.channelMeta.map((entry) => entry.id)).not.toContain("mcp");
  });

  it("says which channels pair, so a page asks only those for requests and approved senders", async () => {
    const pairs: ChannelPlugin = {
      ...settable,
      id: "pairing-channel",
      meta: { ...settable.meta, id: "pairing-channel", label: "Pairs" },
      pairing: { idLabel: "user id" },
    };
    setActivePluginRegistry(
      createTestRegistry([
        { pluginId: "test-channel", plugin: settable, source: "test" },
        { pluginId: "pairing-channel", plugin: pairs, source: "test" },
      ]),
    );
    const respond = vi.fn();
    await channelsHandlers["channels.status"]({
      req: { type: "req", id: "1", method: "channels.status" },
      params: {},
      respond,
      client: null,
      context: { getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }) },
      isWebchatConnect: () => false,
    } as unknown as Parameters<(typeof channelsHandlers)["channels.status"]>[0]);

    const payload = respond.mock.calls[0]?.[1] as { channelHasPairing: Record<string, boolean> };
    expect(payload.channelHasPairing).toMatchObject({ "test-channel": false, "pairing-channel": true });
  });
});
