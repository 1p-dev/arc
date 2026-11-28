import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createMSTeamsTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { isChatUiClient, isWebchatClient, resolveGatewayMessageChannel } from "./message-channel.js";

const emptyRegistry = createTestRegistry([]);
const msteamsPlugin: ChannelPlugin = {
  ...createMSTeamsTestPluginBase(),
};

describe("message-channel", () => {
  beforeEach(() => {
    setActivePluginRegistry(emptyRegistry);
  });

  afterEach(() => {
    setActivePluginRegistry(emptyRegistry);
  });

  it("normalizes gateway message channels and rejects unknown values", () => {
    expect(resolveGatewayMessageChannel("discord")).toBe("discord");
    expect(resolveGatewayMessageChannel(" imsg ")).toBe("imessage");
    expect(resolveGatewayMessageChannel("web")).toBeUndefined();
    expect(resolveGatewayMessageChannel("nope")).toBeUndefined();
  });

  it("normalizes plugin aliases when registered", () => {
    setActivePluginRegistry(createTestRegistry([{ pluginId: "msteams", plugin: msteamsPlugin, source: "test" }]));
    expect(resolveGatewayMessageChannel("teams")).toBe("msteams");
  });

  it("recognizes the control UI for chat correlation without widening webchat permissions", () => {
    const controlUi = { id: "player-one-control-ui", mode: "backend" };
    expect(isChatUiClient(controlUi)).toBe(true);
    expect(isWebchatClient(controlUi)).toBe(false);
    expect(isChatUiClient({ id: "gateway-client", mode: "backend" })).toBe(false);
    // The Sidekick phone apps are chat clients a person types in, as the web UI is.
    expect(isChatUiClient({ id: "player-one-ios", mode: "ui" })).toBe(true);
    expect(isChatUiClient({ id: "player-one-android", mode: "ui" })).toBe(true);
    expect(isWebchatClient({ id: "player-one-ios", mode: "ui" })).toBe(false);
    // A node on a phone, or the desktop app, is not one.
    expect(isChatUiClient({ id: "player-one-macos", mode: "ui" })).toBe(false);
    expect(isChatUiClient({ id: "node-host", mode: "node" })).toBe(false);
  });
});
