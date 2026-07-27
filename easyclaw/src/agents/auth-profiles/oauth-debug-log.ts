/**
 * Persistent NDJSON debug logging for OAuth refresh events.
 *
 * Writes to <stateDir>/oauth-debug.log so custom and split state layouts keep
 * the refresh history on the same durable storage as the auth runtime.
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";

const logPath = path.join(resolveStateDir(), "oauth-debug.log");

export function oauthDebugLog(event: string, data: Record<string, unknown>): void {
  try {
    const ts = new Date().toISOString();
    const line = JSON.stringify({ ts, event, ...data });
    appendFileSync(logPath, line + "\n");
  } catch {
    // Best-effort -- never crash the gateway for a debug log write failure.
  }
}
