import { definePluginEntry } from "player-one/plugin-sdk/plugin-entry";
import { devFakeChannelPlugin } from "./src/channel.js";
import { DEV_FAKE_CHANNEL_ID, isDevFakeChannelEnabled } from "./src/gate.js";
import { registerDevFakeChannelMethods } from "./src/rpc.js";

export { devFakeChannelPlugin } from "./src/channel.js";

/**
 * The fake operator channel: a development fixture for testing how the
 * platform reaches the operator and routes the operator's answers, with no
 * human and no real messaging account. The loader loads it only when the
 * dev-fake gate is open (`src/dev-fake/gate.ts`), and this entry asks the gate
 * again, so on any other process it registers nothing at all.
 */
export default definePluginEntry({
  id: DEV_FAKE_CHANNEL_ID,
  name: "Dev fake channel",
  description:
    "Development-only fake operator channel: an in-memory outbox for what the platform sends, and gateway methods that speak as the operator.",
  register(api) {
    if (!isDevFakeChannelEnabled()) {
      return;
    }
    api.registerChannel({ plugin: devFakeChannelPlugin });
    if (api.registrationMode !== "full") {
      return;
    }
    registerDevFakeChannelMethods(api);
  },
});
