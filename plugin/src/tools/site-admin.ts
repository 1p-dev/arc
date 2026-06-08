/**
 * Tool: site_admin
 *
 * Swiss-army knife for the main agent to manage site configuration:
 * list agents, update agent identity/skills, read config sections, etc.
 *
 * All operations read/write openclaw.json.
 */

import * as fs from "fs/promises";
import * as path from "path";
import * as os from "os";
import { clearUpdateGate } from "../update-gate.js";
import { getBuildInfo } from "../build-info.js";
import { diffConfig, summariseConfigDiff, type ConfigDiff } from "./config-diff.js";

// The config path is resolved lazily through openclaw-paths so it honours
// OPENCLAW_CONFIG_PATH and OPENCLAW_STATE_DIR (k8s tenants put the real file at
// `<state-dir>/openclaw.json`, NOT `~/.openclaw/openclaw.json`). Use the getter
// at every read/write site, never cache the value -- setStateDir() may not have
// run yet when this module is first imported.
import { getConfigPath, getStateDir } from "../openclaw-paths.js";
function configPath(): string { return getConfigPath(); }
function backupDir(): string { return path.join(getStateDir(), "config-backups"); }
function lockPath(): string { return getConfigPath() + ".lock"; }

/**
 * Validate a config object against the gateway's Zod schema by writing it
 * to a temporary file and running the SDK's snapshot reader against it.
 *
 * Uses OPENCLAW_CONFIG_PATH override so the gateway's reader parses our
 * temp file instead of the live config. Returns null if valid, or an
 * array of issue strings if invalid. Falls back gracefully if the SDK
 * import fails (e.g. version mismatch).
 */
/** Sentinel prefix used when the schema validator itself can't run (SDK missing,
 * version mismatch, runtime error). Distinguishable from real schema errors so
 * the writer can decide whether to refuse or allow under an explicit override. */
const VALIDATOR_UNAVAILABLE_PREFIX = "__SCHEMA_VALIDATOR_UNAVAILABLE__:";

async function validateConfig(config: Record<string, any>): Promise<string[] | null> {
  const tmpPath = configPath() + ".validate-tmp";
  try {
    const { readConfigFileSnapshotForWrite } = await import(
      /* webpackIgnore: true */ "openclaw/plugin-sdk/config-runtime"
    );

    // Write candidate config to a temp file
    await fs.writeFile(tmpPath, JSON.stringify(config, null, 2) + "\n", "utf-8");

    // Point the config reader at our temp file
    const origEnv = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = tmpPath;
    try {
      const { snapshot } = await readConfigFileSnapshotForWrite();
      if (snapshot.valid) return null;
      return snapshot.issues.map((i: { path: string; message: string }) =>
        i.path ? `${i.path}: ${i.message}` : i.message
      );
    } finally {
      // Restore original env
      if (origEnv === undefined) {
        delete process.env.OPENCLAW_CONFIG_PATH;
      } else {
        process.env.OPENCLAW_CONFIG_PATH = origEnv;
      }
    }
  } catch (err) {
    // Schema validator unavailable. Mark this distinctly from real schema
    // errors so the writer can offer the operator a dangerous-override path.
    // The old behaviour silently returned null (treated as valid) which let
    // bad configs land on disk and crash-loop the gateway at next restart.
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[site_admin] config validator unavailable: ${msg}`);
    return [`${VALIDATOR_UNAVAILABLE_PREFIX} ${msg}`];
  } finally {
    // Clean up temp file
    await fs.unlink(tmpPath).catch(() => {});
  }
}

type Action = "list_agents" | "get_agent" | "update_agent" | "get_config" | "update_config" | "batch" | "restart" | "clear_update";

type BatchOp =
  | { action: "update_agent"; agentId: string; updates: Record<string, any> }
  | { action: "update_config"; section: string; updates: Record<string, any> };

const SiteAdminInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["list_agents", "get_agent", "update_agent", "get_config", "update_config", "batch", "restart", "clear_update"],
      description:
        "Action to perform. list_agents: show all agents. get_agent: get one agent's config. update_agent: change one agent's fields (pass updates object with multiple fields). get_config: read a config section. update_config: update one config section (merges updates into existing). batch: apply multiple update_agent and/or update_config operations in a single validated write (pass ops array). restart: restart the gateway. clear_update: record that the platform update walkthrough has been applied — writes max(existing db.lastVersion, current build version) to update-db.json. Non-decreasing by construction: rerunning an older version range never moves the marker backwards. Call this at the end of every walkthrough (Mode 1, 2, or 3) so the gate does not re-prompt next turn. Optional 'reason' field records why it was cleared (e.g. 'walkthrough-complete-0.1.4-to-0.2.19').",
    },
    agentId: {
      type: "string",
      description: "Agent ID (required for get_agent and update_agent).",
    },
    updates: {
      type: "object",
      description:
        "Fields to update on the agent (for update_agent). Supports nested paths: identity.name, identity.emoji, identity.avatar, identity.theme, skills (array), tools.profile, tools.alsoAllow (array). Only provided fields are changed.",
      properties: {
        name: { type: "string", description: "Display name for the agent." },
        "identity.name": { type: "string", description: "Identity name (shown in chat)." },
        "identity.emoji": { type: "string", description: "Emoji shown next to agent name." },
        "identity.avatar": { type: "string", description: "Avatar filename (e.g. avatar.webp)." },
        "identity.theme": { type: "string", description: "Theme colour or style." },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Provision skills list (replaces existing).",
        },
        "tools.profile": { type: "string", description: "Tools profile (e.g. coding)." },
        "tools.alsoAllow": {
          type: "array",
          items: { type: "string" },
          description: "Additional allowed tool groups.",
        },
      },
    },
    section: {
      type: "string",
      description: "Top-level config key (for get_config and update_config). e.g. 'gateway', 'tools', 'skills', 'plugins'.",
    },
    ops: {
      type: "array",
      description:
        'Array of operations for batch action. Each op is {action: "update_agent", agentId, updates} or {action: "update_config", section, updates}. All ops are applied to one config snapshot, validated once, written once.',
      items: {
        type: "object",
        required: ["action"],
        properties: {
          action: { type: "string", enum: ["update_agent", "update_config"] },
          agentId: { type: "string" },
          section: { type: "string" },
          updates: { type: "object" },
        },
      },
    },
    reason: {
      type: "string",
      description: "Optional reason string recorded in update-db.json when using clear_update (e.g. 'user-skipped-via-chat').",
    },
    confirmedDangerouslySkipValidation: {
      type: "boolean",
      description:
        "DANGEROUS. Only set after the operator has EXPLICITLY confirmed in this turn that they want to write even though the schema validator can't run. The validator normally writes the candidate to a temp file and parses it through the gateway's strict zod schema before any write touches disk; if that mechanism is broken (SDK missing, version mismatch, runtime error), the write is refused. Setting this flag bypasses that refusal. You MUST warn the operator first that the gateway may fail to restart if the config is malformed, and only set true on an explicit yes. Every bypass write is logged loudly. Never set true on the first attempt or without operator approval.",
    },
  },
} as const;

async function readConfig(): Promise<Record<string, any> | null> {
  try {
    return JSON.parse(await fs.readFile(configPath(), "utf-8"));
  } catch (e: any) {
    console.error(`[site_admin] readConfig failed (path=${configPath()}): ${e.message}`);
    return null;
  }
}

/**
 * Cross-process write lock so two config writers can't interleave a
 * read-modify-write and clobber each other (#73). Exclusive-create a lockfile;
 * if it already exists, wait, and steal it only if it's stale (>30s).
 */
async function acquireConfigLock(timeoutMs = 5000): Promise<() => Promise<void>> {
  const start = Date.now();
  for (;;) {
    try {
      const fh = await fs.open(lockPath(), "wx");
      await fh.writeFile(`${process.pid} ${new Date().toISOString()}`);
      await fh.close();
      return async () => {
        await fs.unlink(lockPath()).catch(() => {});
      };
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      try {
        const st = await fs.stat(lockPath());
        if (Date.now() - st.mtimeMs > 30_000) {
          await fs.unlink(lockPath()).catch(() => {}); // steal a stale lock
          continue;
        }
      } catch {
        continue; // lock vanished between open and stat -- retry
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error("config write lock is busy (another writer holds it); try again");
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

/** Save the current live config to a date-stamped .bak before overwriting it. */
async function backupCurrentConfig(): Promise<string | null> {
  let current: string;
  try {
    current = await fs.readFile(configPath(), "utf-8");
  } catch {
    return null; // nothing to back up (first write)
  }
  await fs.mkdir(backupDir(), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(backupDir(), `openclaw.${stamp}.bak.json`);
  await fs.writeFile(dest, current, "utf-8");
  // Keep the ring bounded; ISO names sort chronologically.
  try {
    const entries = (await fs.readdir(backupDir()))
      .filter((f) => f.startsWith("openclaw.") && f.endsWith(".bak.json"))
      .sort();
    for (let i = 0; i < entries.length - 30; i++) {
      await fs.unlink(path.join(backupDir(), entries[i])).catch(() => {});
    }
  } catch {
    /* best effort */
  }
  return dest;
}

export type WriteConfigResult = { backup: string | null; diff: ConfigDiff };

/**
 * Write config safely (#73). Validates the candidate against the gateway's Zod
 * schema first (live file untouched on failure), then under a cross-process
 * lock: snapshots the live file to a date-stamped .bak, writes atomically
 * (temp file + rename, so a crash or race never leaves trailing garbage), and
 * returns the before→after diff (incl. a size-drop alert) for the caller to
 * surface. No separate diff tool needed.
 */
async function writeConfig(
  config: Record<string, any>,
  opts?: { confirmedDangerouslySkipValidation?: boolean },
): Promise<WriteConfigResult> {
  const issues = await validateConfig(config);
  if (issues && issues.length > 0) {
    const validatorUnavailable =
      issues.length === 1 && issues[0].startsWith(VALIDATOR_UNAVAILABLE_PREFIX);
    if (validatorUnavailable) {
      const reason = issues[0].slice(VALIDATOR_UNAVAILABLE_PREFIX.length).trim();
      if (opts?.confirmedDangerouslySkipValidation) {
        // Operator-confirmed bypass. Loud log so this is visible in journalctl
        // and post-incident review can find every unvalidated write.
        console.warn(
          `[site_admin] DANGEROUS WRITE: schema validator unavailable but ` +
            `operator confirmed bypass. The gateway may fail to restart if this ` +
            `config is malformed. reason="${reason}" pid=${process.pid} ` +
            `ts=${new Date().toISOString()}`,
        );
      } else {
        throw new Error(
          `schema validator unavailable (platform bug): ${reason}. ` +
            `Refusing the write -- a corrupt config would crash-loop the gateway at next restart. ` +
            `If the operator EXPLICITLY confirms (after you warn them the gateway may not restart), retry with confirmedDangerouslySkipValidation: true. ` +
            `Never set that flag without an explicit operator yes in this turn.`,
        );
      }
    } else {
      throw new Error(
        `Config validation failed (live config not modified):\n${issues.join("\n")}`,
      );
    }
  }

  const release = await acquireConfigLock();
  try {
    let before: Record<string, any> = {};
    try {
      before = JSON.parse(await fs.readFile(configPath(), "utf-8"));
    } catch {
      before = {}; // first write or unreadable -- diff against empty
    }

    const diff = diffConfig(before, config);
    const backup = await backupCurrentConfig();

    // Persist via openclaw's writeConfigFile rather than a raw atomic write so
    // the change is visible to the RUNNING gateway immediately -- not just on
    // disk until a restart. writeConfigFile writes atomically to the resolved
    // config path (the $OPENCLAW_STATE_DIR real file; the ~/.openclaw symlink is
    // left intact, same as the old realpath dance) AND re-pins the in-process
    // runtime config snapshot. A raw file write leaves the edit invisible to the
    // live gateway because loadConfig() serves a pinned snapshot and the
    // config-file watcher does not fire on k8s volumes (atomic writes onto
    // /data/state deliver no fs events). `config` is the full disk-read config,
    // so the merge never drops agents a stale snapshot is missing; SecretRefs
    // are preserved on disk.
    const { writeConfigFile } = await import(
      /* webpackIgnore: true */ "openclaw/plugin-sdk/config-runtime"
    );
    await writeConfigFile(config);

    console.log(
      `[site_admin] config written (${summariseConfigDiff(diff)})${backup ? ` backup=${path.basename(backup)}` : ""}`,
    );
    return { backup, diff };
  } finally {
    await release();
  }
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) return null;
  return list.find((a: any) => a.id === agentId) ?? null;
}

function summariseAgent(a: Record<string, any>): Record<string, any> {
  return {
    id: a.id,
    name: a.name ?? a.identity?.name ?? a.id,
    emoji: a.identity?.emoji ?? "",
    avatar: a.identity?.avatar ?? "",
    domain: a.domain ?? "",
    skills: a.skills ?? [],
    workspace: a.workspace ?? "",
    model: a.model?.primary || null,
  };
}

// Keys allowed by the openclaw.json AgentEntrySchema (.strict()).
// Nested paths (e.g. "identity.emoji") are allowed when the root key is here.
const ALLOWED_AGENT_KEYS = new Set([
  "id", "default", "name", "workspace", "agentDir", "model",
  "thinkingDefault", "reasoningDefault", "fastModeDefault",
  "skills", "memorySearch", "humanDelay", "heartbeat",
  "identity", "groupChat", "subagents", "sandbox",
  "params", "tools", "runtime", "emoji",
]);

function applyUpdates(agent: Record<string, any>, updates: Record<string, any>): string[] {
  const changed: string[] = [];

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null) continue;

    if (key.includes(".")) {
      // Nested path like "identity.emoji"
      const parts = key.split(".");
      let target = agent;
      for (let i = 0; i < parts.length - 1; i++) {
        if (!target[parts[i]] || typeof target[parts[i]] !== "object") {
          target[parts[i]] = {};
        }
        target = target[parts[i]];
      }
      const leaf = parts[parts.length - 1];
      if (target[leaf] !== value) {
        target[leaf] = value;
        changed.push(key);
      }
    } else {
      // Top-level field
      if (agent[key] !== value) {
        agent[key] = value;
        changed.push(key);
      }
    }
  }

  return changed;
}

/** Apply an update_agent operation to the in-memory config. Returns a result summary. */
function applyAgentOp(
  config: Record<string, any>,
  agentId: string,
  updates: Record<string, any>,
): { ok: true; agentId: string; changed: string[]; rejected: string[] } | { ok: false; error: string; message: string } {
  if (!agentId) return { ok: false, error: "missing_param", message: "agentId is required" };
  if (!updates || Object.keys(updates).length === 0) {
    return { ok: false, error: "missing_param", message: "updates is required and must not be empty" };
  }
  const agent = findAgent(config, agentId);
  if (!agent) return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'` };

  const rejected: string[] = [];
  const safeUpdates: Record<string, any> = {};
  for (const [key, value] of Object.entries(updates)) {
    const rootKey = key.includes(".") ? key.split(".")[0] : key;
    if (ALLOWED_AGENT_KEYS.has(rootKey)) {
      safeUpdates[key] = value;
    } else {
      rejected.push(key);
    }
  }
  const changed = applyUpdates(agent, safeUpdates);
  return { ok: true, agentId, changed, rejected };
}

/** Apply an update_config operation to the in-memory config. Returns a result summary. */
function applyConfigOp(
  config: Record<string, any>,
  section: string,
  updates: Record<string, any>,
): { ok: true; section: string; updated: string[] } | { ok: false; error: string; message: string } {
  if (!section) return { ok: false, error: "missing_param", message: "section is required" };
  if (!updates || Object.keys(updates).length === 0) {
    return { ok: false, error: "missing_param", message: "updates is required and must not be empty" };
  }
  if (section === "agents") {
    return { ok: false, error: "use_update_agent", message: "Use update_agent for agent changes, not update_config with section='agents'." };
  }

  const existing = config[section];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [key, value] of Object.entries(updates)) {
      if (value !== undefined && value !== null) {
        existing[key] = value;
      }
    }
  } else {
    config[section] = updates;
  }
  return { ok: true, section, updated: Object.keys(updates) };
}

function ok(data: any) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(error: string, message?: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error, message }) }] };
}

export function createSiteAdminTool() {
  return {
    name: "site_admin",
    label: "Site Administration",
    description:
      "Manage site configuration: agents, identity, skills, and tools. Supports batch mode for multiple changes in a single validated write.",
    parameters: SiteAdminInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const action = params.action as Action;
      const agentId = params.agentId as string | undefined;
      const updates = params.updates as Record<string, any> | undefined;
      const section = params.section as string | undefined;
      const ops = params.ops as BatchOp[] | undefined;
      const writeOpts = {
        confirmedDangerouslySkipValidation:
          params.confirmedDangerouslySkipValidation === true,
      };

      const config = await readConfig();
      if (!config) return err("config_not_found", `Could not read ${configPath()}`);

      switch (action) {
        case "list_agents": {
          const agents = config?.agents?.list;
          if (!Array.isArray(agents) || agents.length === 0) {
            return ok({ agents: [], message: "No agents configured." });
          }
          return ok({ agents: agents.map(summariseAgent) });
        }

        case "get_agent": {
          if (!agentId) return err("missing_param", "agentId is required for get_agent");
          const agent = findAgent(config, agentId);
          if (!agent) return err("agent_not_found", `No agent with id '${agentId}'`);
          return ok({ agent });
        }

        case "update_agent": {
          const result = applyAgentOp(config, agentId!, updates!);
          if (!result.ok) return err(result.error, result.message);

          if (result.changed.length === 0 && result.rejected.length === 0) {
            return ok({ agentId, changed: [], message: "No changes needed -- values already match." });
          }
          let written: WriteConfigResult | null = null;
          if (result.changed.length > 0) {
            try {
              written = await writeConfig(config, writeOpts);
            } catch (e: any) {
              return err("write_failed", e.message);
            }
          }

          const parts = [`Updated ${result.changed.length} field(s).`];
          if (result.rejected.length > 0) parts.push(`Rejected ${result.rejected.length} unknown key(s): ${result.rejected.join(", ")}.`);
          if (written) parts.push(summariseConfigDiff(written.diff) + ".");
          if (result.changed.length > 0) parts.push("Gateway restart may be needed for some changes to take effect.");
          return ok({
            agentId,
            changed: result.changed,
            rejected: result.rejected,
            diff: written?.diff,
            backup: written?.backup,
            message: parts.join(" "),
          });
        }

        case "get_config": {
          if (!section) return err("missing_param", "section is required for get_config");
          const value = config[section];
          if (value === undefined) {
            return ok({ section, exists: false, message: `No '${section}' key in config.` });
          }
          return ok({ section, value });
        }

        case "update_config": {
          const result = applyConfigOp(config, section!, updates!);
          if (!result.ok) return err(result.error, result.message);

          let cw: WriteConfigResult;
          try {
            cw = await writeConfig(config, writeOpts);
          } catch (e: any) {
            return err("write_failed", e.message);
          }
          return ok({
            section,
            updated: result.updated,
            diff: cw.diff,
            backup: cw.backup,
            message: `Updated '${section}' config section. ${summariseConfigDiff(cw.diff)}. Gateway restart may be needed for changes to take effect.`,
          });
        }

        case "batch": {
          if (!Array.isArray(ops) || ops.length === 0) {
            return err("missing_param", "ops array is required for batch and must not be empty");
          }

          // Apply all operations to the in-memory config before writing
          const results: Array<Record<string, any>> = [];
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (op.action === "update_agent") {
              const result = applyAgentOp(config, op.agentId, op.updates);
              if (!result.ok) {
                return err(result.error, `ops[${i}]: ${result.message}`);
              }
              results.push({ action: "update_agent", agentId: op.agentId, changed: result.changed, rejected: result.rejected });
            } else if (op.action === "update_config") {
              const result = applyConfigOp(config, op.section, op.updates);
              if (!result.ok) {
                return err(result.error, `ops[${i}]: ${result.message}`);
              }
              results.push({ action: "update_config", section: op.section, updated: result.updated });
            } else {
              return err("invalid_op", `ops[${i}]: action must be "update_agent" or "update_config", got "${(op as any).action}"`);
            }
          }

          // Single validated write for all operations
          let bw: WriteConfigResult;
          try {
            bw = await writeConfig(config, writeOpts);
          } catch (e: any) {
            return err("write_failed", e.message);
          }

          return ok({
            operations: results.length,
            results,
            diff: bw.diff,
            backup: bw.backup,
            message: `Applied ${results.length} operation(s) in a single write. ${summariseConfigDiff(bw.diff)}. Gateway restart may be needed for some changes to take effect.`,
          });
        }

        case "restart": {
          // Trigger the gateway's in-process restart by sending SIGUSR1 to our
          // own process -- the plugin runs INSIDE the gateway process. The run
          // loop's SIGUSR1 handler re-runs gateway start(): it re-reads
          // openclaw.json from disk (rebuilding a stale runtime config snapshot,
          // so agents added since boot reappear) and recreates the server +
          // channels. Same restart config.patch falls through to; works
          // identically on k8s and bare-metal, no process-exit/supervisor
          // dependency. Requires commands.restart !== false (the default).
          //
          // The OLD path stamped env.vars.OPENCLAW_RESTART_AT and relied on the
          // config-file watcher to notice and restart -- but that watcher never
          // fires on k8s volumes (atomic writes to /data/state deliver no fs
          // events), so the button returned instantly and did nothing. See
          // engram: how-the-gateway-restarts-and-config-propagates.
          try {
            process.kill(process.pid, "SIGUSR1");
          } catch (e: any) {
            return err("restart_failed", e?.message ?? String(e));
          }
          return ok({
            restarting: true,
            message: "Gateway restart triggered (SIGUSR1 in-process restart -- re-reads config and reloads agents).",
          });
        }

        case "clear_update": {
          const mainEntry = (config?.agents?.list ?? []).find((a: any) => a?.default);
          const mainWs = (typeof mainEntry?.workspace === "string" && mainEntry.workspace.length > 0)
            ? mainEntry.workspace
            : path.join(os.homedir(), ".openclaw", "workspaces", "main");
          const currentVersion = getBuildInfo().version;
          const reason = typeof params.reason === "string" && params.reason.length > 0
            ? params.reason
            : "walkthrough-complete";
          try {
            const result = await clearUpdateGate({
              mainWorkspace: mainWs,
              currentVersion,
              clearedReason: reason,
            });
            const message = result.preservedExisting
              ? `Update gate already at ${result.lastVersion} (higher than current build ${currentVersion}); marker preserved, updatedAt refreshed.`
              : `Update gate recorded at ${result.lastVersion}.`;
            return ok({
              ...result,
              clearedReason: reason,
              message,
            });
          } catch (e: any) {
            return err("clear_failed", e.message ?? String(e));
          }
        }

        default:
          return err("unknown_action", `Unknown action '${action}'`);
      }
    },
  };
}
