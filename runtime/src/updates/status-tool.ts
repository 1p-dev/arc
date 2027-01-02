/**
 * Read-only deferred agent tool (`updates_status`) exposing the installation's
 * update settings, current versions, real model-list dates, and any pending
 * Arc or model-list updates.
 *
 * Security boundary: strictly read-only. Changing `update.arc`/`update.models`,
 * dismissing the owner's first-choice notice, or applying updates are
 * operator-only actions in Admin > Installation > Runtime > Updates.
 */

import { type AnyAgentTool, jsonResult } from "../agents/tools/common.js";
import { getUpdatesStatusSnapshot } from "./update-coordinator.js";

export function createUpdatesStatusTool(): AnyAgentTool {
  return {
    name: "updates_status",
    label: "Read Updates Status",
    description:
      "Read this installation's current Arc version, model list date, update check settings, and any pending Arc or model list updates. Read-only: cannot enable checks, change choices, or apply updates.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    async execute() {
      try {
        const status = getUpdatesStatusSnapshot();
        return jsonResult({
          status,
          guidance: status.isHosted
            ? "This is a hosted installation: Arc upgrades are managed by your hosting platform and model lists update automatically."
            : "Only the owner can change update settings or apply updates, under Admin > Installation > Runtime > Updates.",
        });
      } catch (cause) {
        return jsonResult({
          error: "updates_status_failed",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },
  };
}
