import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { CONFIG_DIR, resolveUserPath } from "../../utils.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { formatForLog } from "../ws-log.js";
import type { GatewayRequestHandlers } from "./types.js";

// Durable bucket for UI-owned display preferences that belong to the person, not
// the machine: sidebar chat folders today, anything similarly cosmetic later.
// Kept out of openclaw.json deliberately -- a corrupt or truncated config
// crash-loops the gateway, and a sidebar layout must never carry that risk.

export type UiPrefs = Record<string, unknown>;

const MAX_PREFS_BYTES = 512 * 1024;

export function resolveUiPrefsPath(): string {
  const envPath = process.env.OPENCLAW_UI_PREFS?.trim();
  if (envPath) {
    return resolveUserPath(envPath);
  }
  return path.join(CONFIG_DIR, "settings", "ui-prefs.json");
}

export function readUiPrefs(prefsPath: string): UiPrefs {
  try {
    if (!existsSync(prefsPath)) {
      return {};
    }
    const parsed: unknown = JSON.parse(readFileSync(prefsPath, "utf8"));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    // A hand-edited or half-written prefs file degrades to "no preferences
    // yet"; it must never fail the connection that asked for it.
    return {};
  }
}

export function writeUiPrefs(prefsPath: string, prefs: UiPrefs): void {
  const content = `${JSON.stringify(prefs, null, 2)}\n`;
  if (Buffer.byteLength(content, "utf8") > MAX_PREFS_BYTES) {
    throw new Error(`ui prefs exceed ${MAX_PREFS_BYTES} bytes`);
  }
  mkdirSync(path.dirname(prefsPath), { recursive: true });
  const tmpPath = `${prefsPath}.tmp.${randomBytes(8).toString("hex")}`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, prefsPath);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export const uiPrefsHandlers: GatewayRequestHandlers = {
  "ui.prefs.get": async ({ respond }) => {
    try {
      respond(true, { prefs: readUiPrefs(resolveUiPrefsPath()) });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
  "ui.prefs.set": async ({ params, respond }) => {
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
      const prefsPath = resolveUiPrefsPath();
      // Merge per top-level key so two surfaces writing different keys cannot
      // clobber each other; a key set to null is a delete.
      const next: UiPrefs = { ...readUiPrefs(prefsPath) };
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      writeUiPrefs(prefsPath, next);
      respond(true, { prefs: next });
    } catch (err) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, formatForLog(err)));
    }
  },
};
