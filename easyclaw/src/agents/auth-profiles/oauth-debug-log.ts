/**
 * Persistent NDJSON debug logging for OAuth refresh events.
 *
 * Writes to /data/oauth-debug.log (Docker) or ~/.openclaw/oauth-debug.log.
 * Read: `cat /data/oauth-debug.log | jq .` or `tail -f ~/.openclaw/oauth-debug.log | jq .`
 */
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const logPath = (() => {
  try {
    if (existsSync("/data/state")) {
      return "/data/oauth-debug.log";
    }
    return join(homedir(), ".openclaw", "oauth-debug.log");
  } catch {
    return "/tmp/oauth-debug.log";
  }
})();

export function oauthDebugLog(event: string, data: Record<string, unknown>): void {
  try {
    const ts = new Date().toISOString();
    const line = JSON.stringify({ ts, event, ...data });
    appendFileSync(logPath, line + "\n");
  } catch {
    // Best-effort -- never crash the gateway for a debug log write failure.
  }
}
