import { patchUiPrefs, readUiPrefs } from "../../ui-prefs/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

// Durable bucket for UI-owned display preferences that belong to the person, not
// the machine: sidebar chat folders today, anything similarly cosmetic later.
// Stored in easy.db rather than openclaw.json so a cosmetic write cannot affect
// the gateway's boot-critical configuration.

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readSourceId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sourceId = value.trim();
  return sourceId && sourceId.length <= 128 ? sourceId : undefined;
}

export const uiPrefsHandlers: GatewayRequestHandlers = {
  "ui.prefs.get": ({ respond }) => {
    try {
      respond(true, { prefs: readUiPrefs() });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "ui.prefs.set": ({ params, respond }) => {
    const patch = params.prefs;
    if (!isPlainObject(patch)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "ui.prefs.set requires a prefs object"),
      );
      return;
    }
    try {
      respond(true, {
        prefs: patchUiPrefs(patch, undefined, {
          sourceId: readSourceId(params.sourceId),
        }),
      });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
};
