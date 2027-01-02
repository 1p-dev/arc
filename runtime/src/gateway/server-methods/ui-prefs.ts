import { APP_PAGES_PREFS_KEY } from "../../apps/pages.js";
import { APP_PLACEMENTS_PREFS_KEY } from "../../apps/placements.js";
import { APP_RAIL_LEGACY_PREFS_KEY, APP_RAIL_PREFS_KEY } from "../../apps/rail.js";
import { APP_SITE_WIDE_PREFS_KEY } from "../../apps/site-wide-confirm.js";
import { patchUiPrefs, readUiPrefs } from "../../ui-prefs/store.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import { isOwnerOperatorCaller } from "./agent-config-writer.js";
import type { GatewayRequestHandlers } from "./types.js";

// Durable bucket for UI-owned display preferences that belong to the person, not
// the machine: sidebar chat folders today, anything similarly cosmetic later.
// Stored in 1p.db rather than 1p.json so a cosmetic write cannot affect
// the runtime's boot-critical configuration.

/**
 * Keys with one writer of their own, which `ui.prefs.set` refuses: the Arc apps placements, configurable pages, and
 * one-time whole-site confirmations are changed only through their own methods, which check each app's manifest or
 * require the operator's confirmation. They are still read here.
 */
const RESERVED_UI_PREFS_KEYS: ReadonlySet<string> = new Set([
  APP_PLACEMENTS_PREFS_KEY,
  APP_PAGES_PREFS_KEY,
  APP_RAIL_LEGACY_PREFS_KEY,
  APP_RAIL_PREFS_KEY,
  APP_SITE_WIDE_PREFS_KEY,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function readSourceId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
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
  "ui.prefs.set": ({ params, respond, client }) => {
    if (client && !isOwnerOperatorCaller(client)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Only an owner connection may change UI preferences.", {
          details: { code: "owner_only" },
        }),
      );
      return;
    }
    const patch = params.prefs;
    if (!isPlainObject(patch)) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "ui.prefs.set requires a prefs object"));
      return;
    }
    const reserved = Object.keys(patch).find((key) => RESERVED_UI_PREFS_KEYS.has(key.trim()));
    if (reserved) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, `${reserved} has its own methods and is not set through ui.prefs.set`),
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
