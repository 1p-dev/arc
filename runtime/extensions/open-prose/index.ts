import { definePluginEntry, type PlayerOnePluginApi } from "./runtime-api.js";

export default definePluginEntry({
  id: "open-prose",
  name: "OpenProse",
  description: "Plugin-shipped prose skills bundle",
  register(_api: PlayerOnePluginApi) {
    // OpenProse is delivered via plugin-shipped skills.
  },
});
