import { defineChannelPluginEntry } from "player-one/plugin-sdk/core";
import { MCP_CHANNEL_ID, mcpChannelPlugin } from "./src/channel.js";

export { mcpChannelPlugin } from "./src/channel.js";

export default defineChannelPluginEntry({
  id: MCP_CHANNEL_ID,
  name: "Coding harness (MCP)",
  description:
    "Outbound channel for coding harnesses connected over MCP: an agent's message lands in the harness's inbox.",
  plugin: mcpChannelPlugin,
});
