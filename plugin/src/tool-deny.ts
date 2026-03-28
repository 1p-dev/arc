/**
 * Tool deny list -- ensures specified tools are blocked at the config level
 * (tools.deny) so they never load, and also registers a before_tool_call
 * hook as a safety net.
 *
 * On plugin activation, call `ensureToolsDenied(logger)` to patch the
 * openclaw config file if needed, then `registerToolDenyHook(api)` to
 * install the runtime guard.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";

/** Tools that should never be available to agents. */
export const DENIED_TOOLS: string[] = [
  "canvas",           // replaced by :::artifact protocol via web UI appendSystemContext
  "whatsapp_login",   // replaced by whatsapp_connect which handles QR display via serve_file
];

/**
 * Read ~/.openclaw/openclaw.json, ensure tools.deny contains every entry
 * from DENIED_TOOLS, and write back if anything was added.
 */
export async function ensureToolsDenied(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json");

  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf-8");
  } catch {
    log.warn(`tool-deny: could not read ${configPath}, skipping config patch`);
    return;
  }

  let config: Record<string, any>;
  try {
    config = JSON.parse(raw);
  } catch {
    log.warn(`tool-deny: could not parse ${configPath}, skipping config patch`);
    return;
  }

  if (!config.tools || typeof config.tools !== "object") {
    config.tools = {};
  }

  const existing: string[] = Array.isArray(config.tools.deny) ? config.tools.deny : [];
  const existingSet = new Set(existing);
  const toAdd = DENIED_TOOLS.filter((t) => !existingSet.has(t));

  if (toAdd.length === 0) return; // already up to date

  config.tools.deny = [...existing, ...toAdd];

  try {
    await fs.writeFile(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
    log.info(`tool-deny: added [${toAdd.join(", ")}] to tools.deny in config`);
  } catch (err) {
    log.warn(`tool-deny: failed to write ${configPath}: ${err}`);
  }
}

/**
 * Runtime safety net -- blocks denied tools even if the config patch
 * didn't take effect (e.g. config was reloaded without the deny list).
 */
export function registerToolDenyHook(api: {
  on: (event: string, handler: (event: any, ctx: any) => any) => void;
}): void {
  const denySet = new Set(DENIED_TOOLS);
  api.on("before_tool_call", (_event: any, ctx: any) => {
    const toolName: string = ctx.toolName ?? _event.toolName ?? "";
    if (denySet.has(toolName)) {
      return {
        block: true,
        blockReason: `Tool "${toolName}" is disabled by the team-orchestration plugin.`,
      };
    }
  });
}
