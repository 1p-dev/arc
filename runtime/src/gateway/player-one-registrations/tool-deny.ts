/**
 * Tool deny list -- ensures specified tools are blocked at the config level
 * (tools.deny) so they never load, and also registers a before_tool_call
 * hook as a safety net.
 *
 * On plugin activation, call `ensureToolsDenied(logger)` to patch the
 * live config file if needed, then `registerToolDenyHook(api)` to
 * install the runtime guard.
 */

import os from "node:os";
import path from "node:path";
import { PLAYER_ONE_CONFIG_FILENAME } from "../../canon/config-path.js";
import { describePermissionChange, permissionFileNamedBy } from "../../canon/exec-permission-modes.js";
import { describeInstructionFileChangeRefusal } from "../../canon/permission-requests-instructions.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { resolveStateDir } from "../../config/paths.js";
import { sharedInstructionFileAt } from "../../instructions/locations.js";
import { textFromUnknown } from "../../shared/unknown-text.js";

/** Tools that should never be available to agents. */
export const DENIED_TOOLS: string[] = [
  "whatsapp_login", // replaced by whatsapp_connect which handles QR display via serve_file
];

/** The config filenames the file-level guard protects, read from the canon. */
const PROTECTED_CONFIG_FILENAMES: readonly string[] = [PLAYER_ONE_CONFIG_FILENAME];

/** Every file-write surface an agent can reach: the generic fs tools AND the
 * workspace file tools. site_admin is the only sanctioned writer (it
 * validates, locks, backs up, and writes atomically). */
const CONFIG_WRITE_TOOLS = ["edit", "write", "workspace_write_file", "workspace_edit_file"];

function configWriteRefusal(filename: string): string {
  return (
    `Do not write ${filename} directly -- use the site_admin tool instead. ` +
    'For agent changes: site_admin(action="update_agent", agentId=..., updates={...}). ' +
    'For other config sections: site_admin(action="update_config", section=..., updates={...}). ' +
    "site_admin validates against the schema, takes a date-stamped backup, writes atomically under a lock, and reports the diff back. " +
    "Direct edits risk corrupting the config (escaped newlines, missing commas, partial/trailing-garbage writes) and can crash-loop the gateway."
  );
}

/**
 * File-level guards -- block specific tools from touching protected files.
 * The tool call is intercepted at runtime; the agent receives an error
 * message explaining which tool to use instead.
 */
const PROTECTED_FILES: Array<{
  /** Filename matched at a path-segment boundary (case-insensitive). */
  pattern: string;
  /** Tools to block (normalised names -- pi-coding-agent conventions). */
  tools: string[];
  /** Message returned to the agent when blocked. */
  reason: string;
}> = PROTECTED_CONFIG_FILENAMES.map((filename) => ({
  pattern: filename,
  tools: CONFIG_WRITE_TOOLS,
  reason: configWriteRefusal(filename),
}));

/**
 * Does this path name a guarded file?
 *
 * The guarded name must start a path segment, so `/data/state/1p.json`, a
 * bare `1p.json` and the rotated `1p.json.bak` beside it are all guarded
 * while an ordinary workspace file that merely ENDS in the name (`team-1p.json`)
 * is not: a plain substring test would refuse innocent writes.
 */
function pathNamesGuardedFile(lowerPath: string, lowerPattern: string): boolean {
  for (let from = 0; ; ) {
    const at = lowerPath.indexOf(lowerPattern, from);
    if (at === -1) {
      return false;
    }
    if (at === 0 || lowerPath[at - 1] === "/") {
      return true;
    }
    from = at + 1;
  }
}

/** The entries of DENIED_TOOLS that the config's `tools.deny` does not carry yet. */
function deniedToolsMissingFrom(config: Record<string, any>): string[] {
  const deny: unknown = config.tools && typeof config.tools === "object" ? config.tools.deny : undefined;
  const existing = new Set(Array.isArray(deny) ? deny : []);
  return DENIED_TOOLS.filter((tool) => !existing.has(tool));
}

/**
 * Read the live config file, ensure tools.deny contains every entry
 * from DENIED_TOOLS, and write back if anything was added.
 *
 * `signal` is the gateway's close (`gateway/boot-jobs.ts`): once it aborts, a
 * write that has not begun is dropped and the rejection is left to the boot
 * job's owner, which expects it. The next boot adds the entries instead.
 */
export async function ensureToolsDenied(
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  // Locked read-modify-write with a runtime snapshot refresh (#139): the raw
  // disk write left the running runtime's pinned snapshot stale, so the deny
  // list neither took effect until restart nor survived the runtime's next
  // own config write. Fail-open: a lock timeout or unreadable config must
  // never brick boot.
  try {
    const outcome = await mutateConfigFile(
      (config) => {
        const toAdd = deniedToolsMissingFrom(config);
        if (toAdd.length === 0) {
          return SKIP_WRITE;
        } // already up to date
        if (!config.tools || typeof config.tools !== "object") {
          config.tools = {};
        }
        config.tools.deny = [...(Array.isArray(config.tools.deny) ? config.tools.deny : []), ...toAdd];
        return toAdd;
        // Generous lock budget: a queued boot write must wait its turn, not
        // silently drop. In-process waiters hand off FIFO without polling, so
        // this budget is only ever consumed by real cross-process contention.
      },
      {
        lockTimeoutMs: 60_000,
        label: "tools-denied",
        // Every boot but the first finds the list complete; that answer needs
        // one read, not the config lock (#878's boot: 9 to 10 s in the queue).
        nothingToWrite: (config) => deniedToolsMissingFrom(config).length === 0,
        signal,
      },
    );
    if (outcome !== SKIP_WRITE) {
      log.info(`tool-deny: added [${outcome.join(", ")}] to tools.deny in config`);
    }
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    log.warn(`tool-deny: config patch failed (non-fatal): ${textFromUnknown(err)}`);
  }
}

/**
 * Extract the target file path from a tool call's parameters.
 * Pi-coding-agent uses `path`; Claude Code style uses `file_path`.
 */
function extractFilePath(event: any): string | undefined {
  const params = event?.params;
  if (!params || typeof params !== "object") {
    return undefined;
  }
  const raw = params.path ?? params.file_path;
  return typeof raw === "string" ? raw : undefined;
}

/**
 * The tools that change a file, for the permission-file guard: the generic
 * file tools, the patch tool and every workspace tool that writes, moves or
 * deletes a file. Agents never change permissions (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9 and decision 5). The generic tools also
 * meet the path policy (`infra/agent-protected-path.ts`), which knows where
 * the files are; the workspace tools' paths are relative to a workspace root
 * and never meet it, so this guard names the files by name for all of them.
 */
const PERMISSION_FILE_WRITE_TOOLS = new Set([
  ...CONFIG_WRITE_TOOLS,
  "apply_patch",
  "workspace_move_file",
  "workspace_delete_file",
]);

const PATCH_FILE_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu;

/** Every path a file-changing call names: its target, a move's destination, a patch's file lines. */
function pathsChangedBy(event: unknown): string[] {
  const params = (event as { params?: unknown } | null | undefined)?.params;
  if (!params || typeof params !== "object") {
    return [];
  }
  const { path, file_path, destinationPath, input } = params as Record<string, unknown>;
  const paths = [path, file_path, destinationPath].filter((value): value is string => typeof value === "string");
  if (typeof input === "string") {
    for (const match of input.matchAll(PATCH_FILE_LINE)) {
      paths.push(match[1].trim());
    }
  }
  return paths;
}

/**
 * The generic file tools that change a file. Their paths meet the path policy
 * too (`infra/agent-protected-path.ts`), which refuses the shared instruction
 * files wherever a path resolves; this guard says so before the call runs.
 */
const INSTRUCTION_FILE_WRITE_TOOLS = new Set(["write", "edit", "apply_patch"]);

/**
 * The shared instruction file a file-changing call names by an absolute path,
 * after `..`, links and case (`instructions/locations.ts`), or null. A
 * relative path is the tool's to resolve against its own folder, and the path
 * policy refuses it there; a Workspace tool's paths are relative to a
 * Workspace, and its own guard refuses them (`workspaces/tools/shared.ts`).
 */
function sharedInstructionFileChangedBy(event: unknown): string | null {
  for (const changed of pathsChangedBy(event)) {
    const expanded = changed === "~" || changed.startsWith("~/") ? path.join(os.homedir(), changed.slice(1)) : changed;
    if (!path.isAbsolute(expanded)) {
      continue;
    }
    const file = sharedInstructionFileAt(expanded, resolveStateDir());
    if (file) {
      return file.fileName;
    }
  }
  return null;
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
      if (!fileGuards.has(tool)) {
        fileGuards.set(tool, []);
      }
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

    // Layer 2: the permission files, in every mode
    if (PERMISSION_FILE_WRITE_TOOLS.has(toolName)) {
      for (const changed of pathsChangedBy(_event)) {
        const file = permissionFileNamedBy(changed);
        if (file) {
          const refusal = describePermissionChange(file);
          return {
            block: true,
            blockReason: `${refusal.charAt(0).toUpperCase()}${refusal.slice(1)}.`,
          };
        }
      }
    }

    // Layer 2b: the shared instruction files, which an agent changes only on the operator's yes on a card
    if (INSTRUCTION_FILE_WRITE_TOOLS.has(toolName)) {
      const file = sharedInstructionFileChangedBy(_event);
      if (file) {
        return { block: true, blockReason: `${describeInstructionFileChangeRefusal(file)}.` };
      }
    }

    // Layer 3: file-level guards
    const guards = fileGuards.get(toolName);
    if (guards) {
      const filePath = extractFilePath(_event);
      if (filePath) {
        const lowerPath = filePath.toLowerCase().replace(/\\/g, "/");
        for (const guard of guards) {
          if (pathNamesGuardedFile(lowerPath, guard.pattern.toLowerCase())) {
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
