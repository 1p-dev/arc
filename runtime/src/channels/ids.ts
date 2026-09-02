// The channel-id vocabulary is canon (single-source-of-truth seed 5 F2):
// src/canon/channel-ids.ts owns the list. This module stays the historical
// import point so shared config/sandbox code keeps a leaf-module path that
// never pulls channel registry helpers or plugin runtime state.
export { CHANNEL_IDS, CHAT_CHANNEL_ORDER } from "../canon/channel-ids.js";
export type { ChatChannelId } from "../canon/channel-ids.js";
