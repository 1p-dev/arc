/**
 * Tool deny list -- ensures specified tools are blocked at the config level
 * (tools.deny) so they never load, and also registers a before_tool_call
 * hook as a safety net.
 *
 * On plugin activation, call `ensureToolsDenied(logger)` to patch the
 * openclaw config file if needed, then `registerToolDenyHook(api)` to
 * install the runtime guard.
 */

import { mutateConfigFile, SKIP_WRITE } from "./config-write.js";

/** Tools that should never be available to agents. */
export const DENIED_TOOLS: string[] = [
  "oc_canvas",        // replaced by :::artifact protocol via web UI appendSystemContext
  "whatsapp_login",   // replaced by whatsapp_connect which handles QR display via serve_file
];

/**
 * File-level guards -- block specific tools from touching protected files.
 * The tool call is intercepted at runtime; the agent receives an error
 * message explaining which tool to use instead.
 */
const PROTECTED_FILES: Array<{
  /** Substring match against the resolved path (case-insensitive). */
  pattern: string;
  /** Tools to block (normalised names -- pi-coding-agent conventions). */
  tools: string[];
  /** Message returned to the agent when blocked. */
  reason: string;
}> = [
  {
    pattern: "openclaw.json",
    // Every file-write surface the agent can reach: the generic fs tools AND
    // the workspace file tools. site_admin is the only sanctioned writer (it
    // validates, locks, backs up, and writes atomically).
    tools: ["edit", "write", "workspace_write_file", "workspace_edit_file"],
    reason:
      'Do not write openclaw.json directly -- use the site_admin tool instead. ' +
      'For agent changes: site_admin(action="update_agent", agentId=..., updates={...}). ' +
      'For other config sections: site_admin(action="update_config", section=..., updates={...}). ' +
      'site_admin validates against the schema, takes a date-stamped backup, writes atomically under a lock, and reports the diff back. ' +
      'Direct edits risk corrupting the config (escaped newlines, missing commas, partial/trailing-garbage writes) and can crash-loop the gateway.',
  },
];

/**
 * Read openclaw.json, ensure tools.deny contains every entry
 * from DENIED_TOOLS, and write back if anything was added.
 */
export async function ensureToolsDenied(
  log: { info: (msg: string) => void; warn: (msg: string) => void },
): Promise<void> {
  // Locked read-modify-write with a runtime snapshot refresh (#139): the raw
  // disk write left the running gateway's pinned snapshot stale, so the deny
  // list neither took effect until restart nor survived the gateway's next
  // own config write. Fail-open: a lock timeout or unreadable config must
  // never brick boot.
  try {
    const outcome = await mutateConfigFile((config) => {
      if (!config.tools || typeof config.tools !== "object") {
        config.tools = {};
      }
      const existing: string[] = Array.isArray(config.tools.deny) ? config.tools.deny : [];
      const existingSet = new Set(existing);
      const toAdd = DENIED_TOOLS.filter((t) => !existingSet.has(t));
      if (toAdd.length === 0) return SKIP_WRITE; // already up to date
      config.tools.deny = [...existing, ...toAdd];
      return toAdd;
      // Generous lock budget: a queued boot write must wait its turn, not
      // silently drop. In-process waiters hand off FIFO without polling, so
      // this budget is only ever consumed by real cross-process contention.
    }, { lockTimeoutMs: 60_000, label: "tools-denied" });
    if (outcome !== SKIP_WRITE) {
      log.info(`tool-deny: added [${outcome.join(", ")}] to tools.deny in config`);
    }
  } catch (err) {
    log.warn(`tool-deny: config patch failed (non-fatal): ${err}`);
  }
}

/**
 * Extract the target file path from a tool call's parameters.
 * Pi-coding-agent uses `path`; Claude Code style uses `file_path`.
 */
function extractFilePath(event: any): string | undefined {
  const params = event?.params;
  if (!params || typeof params !== "object") return undefined;
  const raw = params.path ?? params.file_path;
  return typeof raw === "string" ? raw : undefined;
}

/**
 * Runtime safety net -- blocks denied tools even if the config patch
 * didn't take effect (e.g. config was reloaded without the deny list).
 *
 * Also enforces file-level guards from PROTECTED_FILES.
 */
export function registerToolDenyHook(api: {
  on: (event: string, handler: (event: any, ctx: any) => any) => void;
}): void {
  const denySet = new Set(DENIED_TOOLS);

  // Pre-build a lookup: toolName -> [{ pattern, reason }]
  const fileGuards = new Map<string, Array<{ pattern: string; reason: string }>>();
  for (const entry of PROTECTED_FILES) {
    for (const tool of entry.tools) {
      if (!fileGuards.has(tool)) fileGuards.set(tool, []);
      fileGuards.get(tool)!.push({ pattern: entry.pattern, reason: entry.reason });
    }
  }

  api.on("before_tool_call", (_event: any, ctx: any) => {
    const toolName: string = ctx.toolName ?? _event.toolName ?? "";

    // Layer 1: full tool deny
    if (denySet.has(toolName)) {
      return {
        block: true,
        blockReason: `Tool "${toolName}" is disabled by the team-orchestration plugin.`,
      };
    }

    // Layer 2: file-level guards
    const guards = fileGuards.get(toolName);
    if (guards) {
      const filePath = extractFilePath(_event);
      if (filePath) {
        const lowerPath = filePath.toLowerCase().replace(/\\/g, "/");
        for (const guard of guards) {
          if (lowerPath.includes(guard.pattern.toLowerCase())) {
            return {
              block: true,
              blockReason: guard.reason,
            };
          }
        }
      }
    }
  });
}
