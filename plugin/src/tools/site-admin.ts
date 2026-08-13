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
import { isDeepStrictEqual } from "node:util";
import {
  beginUpdateWalkthrough,
  clearUpdateGate,
  UPDATE_LOCK_STALE_MS,
  type UpdateCompletionOutcome,
} from "../update-gate.js";
import { getBuildInfo } from "../build-info.js";
import { emitAgentsUpdated } from "../events/publishers.js";
import { diffConfig, summariseConfigDiff, type ConfigDiff } from "./config-diff.js";

// The config path is resolved lazily through openclaw-paths so it honours
// OPENCLAW_CONFIG_PATH and OPENCLAW_STATE_DIR (k8s tenants put the real file at
// `<state-dir>/openclaw.json`, NOT `~/.openclaw/openclaw.json`). Use the getter
// at every read/write site, never cache the value -- setStateDir() may not have
// run yet when this module is first imported.
import { getConfigPath, getStateDir } from "../openclaw-paths.js";
import { resolveDefaultAgentWorkspaceDirSync } from "../agent-workspace.js";
import { acquireConfigLock, composeAgentsIntoConfig, stripAgentsListForDisk } from "../config-write.js";
import { ENGRAM_AGENT_ID } from "../system-agent-policy.js";
function configPath(): string { return getConfigPath(); }
function backupDir(): string { return path.join(getStateDir(), "config-backups"); }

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

type Action = "list_agents" | "get_agent" | "update_agent" | "get_config" | "update_config" | "batch" | "restart" | "clear_update" | "begin_update";

type BatchOp =
  | { action: "update_agent"; agentId: string; updates: Record<string, any> }
  | { action: "update_config"; section: string; updates: Record<string, any>; replace?: boolean };

const SiteAdminInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: ["list_agents", "get_agent", "update_agent", "get_config", "update_config", "batch", "restart", "clear_update", "begin_update"],
      description:
        "Action to perform. list_agents: show all agents. get_agent: get one agent's config. update_agent: change one agent's fields (pass updates object with multiple fields). get_config: read a config section. update_config: update one config section (merges updates into existing; it CANNOT delete a key -- a null value is ignored, not removed, and the result lists such keys under 'skipped'. To delete, use the gateway tool's config.patch root merge-patch, which removes on null). batch: apply multiple update_agent and/or update_config operations in a single validated write (pass ops array). restart: restart the gateway. begin_update: claim the update walkthrough for THIS conversation (call at the start of every walkthrough, before any change). Returns acquired:true, or acquired:false when another conversation is actively mid-walkthrough — then STOP and tell the operator it is already being handled there; pass force:true only after the operator explicitly says to take it over here. The claim self-expires after ~15 quiet minutes and is released by clear_update. clear_update: record the terminal walkthrough result, advance the non-decreasing version marker and release the reduced-site gate. Call it after complete, partial and bailed walkthroughs, and immediately when the operator asks to use the site. Set outcome to complete, partial or operator-deferred and put unresolved work in the report and main AGENTS.md follow-up. Optional 'reason' records the specific result.",
    },
    agentId: {
      type: "string",
      description: "Agent ID (required for get_agent and update_agent).",
    },
    updates: {
      type: "object",
      description:
        "Identity, display, and skills fields to update on the agent (for update_agent). Per-agent tool policy is managed in Agents > Advanced > Tools and cannot be changed with site_admin.",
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
      },
    },
    section: {
      type: "string",
      description: "Top-level config key (for get_config and update_config). e.g. 'gateway', 'tools', 'skills', 'plugins'.",
    },
    replace: {
      type: "boolean",
      description:
        "update_config only. Applies per KEY of 'updates', never to the section as a whole. Default false: if a key's value is a nested map (e.g. env.vars, models.providers) and your value omits keys the existing map already has, the write is REFUSED so a partial value can't silently delete them -- pass the full map. Set true to deliberately overwrite that one named map wholesale, dropping the keys you omit FROM IT. This does NOT replace the section: keys of the section you leave out of 'updates' are always left alone, and no value of 'replace' can delete them.",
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
          replace: { type: "boolean" },
        },
      },
    },
    reason: {
      type: "string",
      description: "Optional reason string recorded in update-db.json when using clear_update (e.g. 'user-skipped-via-chat').",
    },
    outcome: {
      type: "string",
      enum: ["complete", "partial", "operator-deferred"],
      description:
        "clear_update only. Terminal walkthrough result. Use complete only when every action verified, partial when work remains, and operator-deferred when the operator asked to use the site before completion. The gate is released for every outcome.",
    },
    force: {
      type: "boolean",
      description:
        "begin_update only. Take over a walkthrough that another conversation is actively running. Set true ONLY after the operator has explicitly asked to run the update in THIS conversation (e.g. the other window is stuck) — never to race a live walkthrough on your own initiative.",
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
    return composeAgentsIntoConfig(JSON.parse(await fs.readFile(configPath(), "utf-8")));
  } catch (e: any) {
    console.error(`[site_admin] readConfig failed (path=${configPath()}): ${e.message}`);
    return null;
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

  const release = await acquireConfigLock(5000, "site-admin");
  try {
    let before: Record<string, any> = {};
    try {
      before = JSON.parse(await fs.readFile(configPath(), "utf-8"));
    } catch {
      before = {}; // first write or unreadable -- diff against empty
    }

    const currentEngram = findAgent(composeAgentsIntoConfig(before), ENGRAM_AGENT_ID);
    const nextEngram = findAgent(config, ENGRAM_AGENT_ID);
    const routesToEngram = Array.isArray(config.bindings) && config.bindings.some(
      (binding: { agentId?: unknown }) =>
        typeof binding?.agentId === "string" &&
        binding.agentId.trim().toLowerCase() === ENGRAM_AGENT_ID,
    );
    if (!isDeepStrictEqual(nextEngram, currentEngram) || routesToEngram) {
      throw new Error(
        "protected_system_agent: Engram's agent configuration and channel bindings are fixed; configure only its Model Router rule",
      );
    }

    // Diff the DISK PROJECTION, not the composed in-memory config. In files-only
    // mode writeConfigFile persists no agents.list (entries live in per-agent
    // files), so diffing the composed config reports the whole roster as a
    // phantom +agents.list (~30KB) on every write and computes the size-drop
    // alert on bytes that never hit disk. Strip both sides to what is persisted.
    // See #146.
    const diff = diffConfig(stripAgentsListForDisk(before), stripAgentsListForDisk(config));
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
  "params", "runtime", "emoji",
]);

const TOOL_POLICY_AUTHORITY_MESSAGE =
  "Per-agent tool policy is operator-managed in Agents > Advanced > Tools. " +
  "site_admin cannot change tools or tools.*; the canonical writer is agent.tools.set.";

function agentToolPolicyUpdateKeys(updates: Record<string, any>): string[] {
  return Object.keys(updates).filter((key) => key === "tools" || key.startsWith("tools."));
}

function toolPolicyAuthorityError(keys: string[]): {
  ok: false;
  error: "tool_policy_authority";
  message: string;
} {
  return {
    ok: false,
    error: "tool_policy_authority",
    message: `${TOOL_POLICY_AUTHORITY_MESSAGE} Refused field(s): ${keys.join(", ")}.`,
  };
}

// Display/identity fields that the UI picks up live via an agents.updated nudge
// (no gateway restart, no page refresh). Used to give the agent an accurate
// "applied live" vs "restart may be needed" message after update_agent.
const LIVE_AGENT_FIELDS = new Set([
  "name", "emoji",
  "identity.name", "identity.emoji", "identity.avatar", "identity.theme",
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
export function applyAgentOp(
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
  if (agentId === "engram") {
    return {
      ok: false,
      error: "protected_system_agent",
      message: "Engram's system identity, workspace, prompt and tool configuration are fixed. Set its model through Model Routing.",
    };
  }

  // Per-agent tool policy has one authority: agent.tools.set (the Advanced >
  // Tools UI). A dotted path is a wholesale array assignment here, so allowing
  // even one tools.* field can silently erase the agent's complete role policy.
  // Reject the whole operation before applying any otherwise-safe field.
  const toolPolicyKeys = agentToolPolicyUpdateKeys(updates);
  if (toolPolicyKeys.length > 0) return toolPolicyAuthorityError(toolPolicyKeys);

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

/**
 * Apply an update_config operation to the in-memory config. Returns a result summary.
 *
 * `updated` lists only the keys this call actually wrote, and `skipped` the ones it
 * ignored. Reporting every supplied key as updated regardless of what happened let a
 * failed removal read as a success: a `{slack: null}` teardown returned `updated:
 * ["slack"]` with a zero-change diff while the key sat untouched on disk (2026-08-09).
 */
export function applyConfigOp(
  config: Record<string, any>,
  section: string,
  updates: Record<string, any>,
  replace = false,
):
  | { ok: true; section: string; updated: string[]; skipped: string[] }
  | { ok: false; error: string; message: string } {
  if (!section) return { ok: false, error: "missing_param", message: "section is required" };
  if (!updates || Object.keys(updates).length === 0) {
    return { ok: false, error: "missing_param", message: "updates is required and must not be empty" };
  }
  if (section === "agents") {
    return { ok: false, error: "use_update_agent", message: "Use update_agent for agent changes, not update_config with section='agents'." };
  }

  const updated: string[] = [];
  const skipped: string[] = [];

  const existing = config[section];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [key, value] of Object.entries(updates)) {
      // A null or absent value is IGNORED, never deleted: update_config has no
      // removal path. The gateway's config.patch is RFC 7386 and DOES delete on
      // null, so the two writers disagree -- record the skip rather than let the
      // caller believe the key was written.
      if (value === undefined || value === null) {
        skipped.push(key);
        continue;
      }
      const prev = existing[key];
      // Guard the silent footgun: assigning a PARTIAL object to a nested map
      // (env.vars, models.providers, ...) replaces it wholesale and drops every
      // key the new value omits. A {vars:{XAI_API_KEY}} update once wiped 21 of
      // 22 env keys (2026-06-24). Refuse a key-dropping replace unless the caller
      // explicitly opts in with replace:true.
      if (
        !replace &&
        prev &&
        typeof prev === "object" &&
        !Array.isArray(prev) &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value)
      ) {
        const next = value as Record<string, unknown>;
        const dropped = Object.keys(prev).filter((k) => !(k in next));
        if (dropped.length > 0) {
          return {
            ok: false,
            error: "would_drop_keys",
            message:
              `Refusing update_config: ${section}.${key} is a map and your value omits ` +
              `${dropped.length} existing key(s) (${dropped.slice(0, 6).join(", ")}` +
              `${dropped.length > 6 ? ", …" : ""}), which would DELETE them. Pass the FULL ` +
              `map (every existing key plus your change), or set replace:true to intentionally replace it.`,
          };
        }
      }
      existing[key] = value;
      updated.push(key);
    }
  } else {
    const fresh: Record<string, any> = {};
    for (const [key, value] of Object.entries(updates)) {
      if (value === undefined || value === null) {
        skipped.push(key);
        continue;
      }
      fresh[key] = value;
      updated.push(key);
    }
    if (updated.length > 0) config[section] = fresh;
  }

  // Every supplied value was null/absent, so the call asked for nothing this writer
  // can do -- almost always an attempted deletion. Refuse loudly instead of taking a
  // backup, writing an identical file and reporting success.
  if (updated.length === 0) {
    return {
      ok: false,
      error: "no_op_update",
      message:
        `Refusing update_config: nothing to write. Every value you passed for '${section}' ` +
        `(${skipped.join(", ")}) was null or absent, and update_config IGNORES nulls -- they ` +
        `never delete. To REMOVE a key: if it lives inside a named sub-map (e.g. ` +
        `${section}.<map>.<key>), re-send that whole map with replace:true and the key omitted. ` +
        `If it is a direct child of '${section}' (e.g. ${section}.${skipped[0]}), update_config ` +
        `cannot do it at all -- there is no section-level replace; use the gateway tool's root ` +
        `merge-patch, which deletes on null: gateway({action:"config.patch", ` +
        `raw:"{\\"${section}\\":{\\"${skipped[0]}\\":null}}", acknowledged_skills_loaded:true, baseHash:"<from config.get>"}). ` +
        `To CHANGE a key, pass its new value.`,
    };
  }

  return { ok: true, section, updated, skipped };
}

/**
 * Apply agent field updates and persist them through the SAME validated,
 * locked, backed-up, runtime-refreshing write path the `site_admin` tool uses.
 * Shared so other tools (e.g. `onboarding_complete`) can set identity without
 * hand-rolling a config writer. Throws on a missing/invalid config or unknown
 * agent; returns the changed + rejected field lists.
 */
export async function updateAgentFieldsSafely(
  agentId: string,
  updates: Record<string, any>,
): Promise<{ changed: string[]; rejected: string[] }> {
  const config = await readConfig();
  if (!config) throw new Error(`config_not_found: ${configPath()}`);
  const result = applyAgentOp(config, agentId, updates);
  if (!result.ok) throw new Error(`${result.error}: ${result.message}`);
  if (result.changed.length > 0) {
    await writeConfig(config);
    notifyAgentsChanged({ action: "update_agent", agentId });
  }
  return { changed: result.changed, rejected: result.rejected };
}

/**
 * Apply an arbitrary mutation to openclaw.json through the SANCTIONED write path
 * (schema-validate -> cross-process lock -> dated backup -> atomic write -> re-pin
 * the live runtime snapshot). The mutator edits the full disk-read config in place.
 * Other gateway tools that must change config (e.g. enabling the acpx runtime) use
 * this instead of hand-rolling a write -- a malformed or non-atomic write
 * crash-loops the tenant (config-safety). Never throws; returns a result.
 */
export async function mutateConfigSafely(
  mutate: (config: Record<string, any>) => void,
  opts?: { confirmedDangerouslySkipValidation?: boolean },
): Promise<
  | { ok: true; backup: string | null; diff: ConfigDiff }
  | { ok: false; error: string; message: string }
> {
  const config = await readConfig();
  if (!config) {
    return { ok: false, error: "config_not_found", message: `Could not read ${configPath()}` };
  }
  try {
    mutate(config);
  } catch (e: any) {
    return { ok: false, error: "mutate_failed", message: e?.message ?? String(e) };
  }
  try {
    const cw = await writeConfig(config, opts);
    return { ok: true, backup: cw.backup, diff: cw.diff };
  } catch (e: any) {
    return { ok: false, error: "write_failed", message: e?.message ?? String(e) };
  }
}

/**
 * Push a live `agents.updated` so every open UI re-fetches agent identity at
 * once -- this is what makes a rename (or emoji/avatar change) show up without
 * a manual refresh. The config-file watcher would emit the same event, but it
 * does NOT fire on k8s atomic writes (no fs event on /data/state), so we nudge
 * explicitly here, exactly as the forge-commit path does. Fire-and-forget: the
 * write already succeeded, so a missed nudge is cosmetic, never fatal.
 */
function notifyAgentsChanged(payload: Record<string, unknown>): void {
  try {
    emitAgentsUpdated(payload);
  } catch {
    // Non-fatal: the config write landed; only the live refresh nudge was lost.
  }
}

function ok(data: any) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(error: string, message?: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error, message }) }] };
}

export function createSiteAdminTool(sessionKey?: string) {
  return {
    name: "site_admin",
    label: "Site Administration",
    description:
      "Manage site configuration, agent identity, and skills. Per-agent tool policy is operator-managed in Agents > Advanced > Tools and is not writable here. Supports batch mode for multiple changes in a single validated write.",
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
            notifyAgentsChanged({ action: "update_agent", agentId });
          }

          const parts = [`Updated ${result.changed.length} field(s).`];
          if (result.rejected.length > 0) parts.push(`Rejected ${result.rejected.length} unknown key(s): ${result.rejected.join(", ")}.`);
          if (written) parts.push(summariseConfigDiff(written.diff) + ".");
          // Identity/display fields apply live (notifyAgentsChanged pushed an
          // agents.updated). Only tell the agent a restart might be needed when a
          // field that genuinely needs one (tools, skills, model, ...) changed --
          // otherwise it wrongly advises the user to refresh after a rename.
          const allLive =
            result.changed.length > 0 && result.changed.every((f) => LIVE_AGENT_FIELDS.has(f));
          if (allLive) {
            parts.push("Applied live: the new name/look updates in any open window within a moment, no refresh or restart needed.");
          } else if (result.changed.length > 0) {
            parts.push("Gateway restart may be needed for some changes to take effect.");
          }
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
          const result = applyConfigOp(config, section!, updates!, params.replace === true);
          if (!result.ok) return err(result.error, result.message);

          let cw: WriteConfigResult;
          try {
            cw = await writeConfig(config, writeOpts);
          } catch (e: any) {
            return err("write_failed", e.message);
          }
          const skippedNote = result.skipped.length
            ? ` IGNORED ${result.skipped.length} null/absent value(s) (${result.skipped.join(", ")}) -- update_config cannot delete keys.`
            : "";
          return ok({
            section,
            updated: result.updated,
            skipped: result.skipped,
            diff: cw.diff,
            backup: cw.backup,
            message: `Updated '${section}' config section. ${summariseConfigDiff(cw.diff)}.${skippedNote} Gateway restart may be needed for changes to take effect.`,
          });
        }

        case "batch": {
          if (!Array.isArray(ops) || ops.length === 0) {
            return err("missing_param", "ops array is required for batch and must not be empty");
          }

          // Preflight protected policy fields before touching the in-memory
          // snapshot so a later forbidden op cannot partially apply an earlier
          // op, even transiently. The batch remains all-or-nothing.
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (op.action !== "update_agent") continue;
            const toolPolicyKeys = agentToolPolicyUpdateKeys(op.updates ?? {});
            if (toolPolicyKeys.length > 0) {
              const rejection = toolPolicyAuthorityError(toolPolicyKeys);
              return err(rejection.error, `ops[${i}]: ${rejection.message}`);
            }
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
              const result = applyConfigOp(config, op.section, op.updates, op.replace === true);
              if (!result.ok) {
                return err(result.error, `ops[${i}]: ${result.message}`);
              }
              results.push({ action: "update_config", section: op.section, updated: result.updated, skipped: result.skipped });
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
          if (ops.some((op) => op.action === "update_agent")) {
            notifyAgentsChanged({ action: "batch" });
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

        case "begin_update": {
          const mainWs = resolveDefaultAgentWorkspaceDirSync(config);
          if (!sessionKey) {
            // No session identity on this call path (e.g. HTTP tools/invoke).
            // Degrade OPEN: never let missing lock context block a walkthrough.
            return ok({
              acquired: true,
              unlocked: true,
              message:
                "Walkthrough claim skipped (no session identity on this call path) — proceed, but be aware another conversation could run concurrently.",
            });
          }
          try {
            const targetVersion =
              ((globalThis as any).__updateGateCurrentVersion as string | undefined) ??
              getBuildInfo().version;
            const result = await beginUpdateWalkthrough({
              mainWorkspace: mainWs,
              sessionKey,
              targetVersion,
              force: params.force === true,
            });
            if (!result.acquired) {
              return ok({
                ...result,
                message:
                  `NOT acquired: another conversation is mid-walkthrough (started ${result.heldForMinutes}m ago, active ${result.lastActiveMinutes}m ago). ` +
                  "STOP — do not run the walkthrough here. Tell the operator it is already being handled in their other chat. " +
                  "Only if the operator explicitly says to take it over here, call begin_update again with force:true. " +
                  `A quiet walkthrough frees itself after ${Math.round(UPDATE_LOCK_STALE_MS / 60_000)} minutes.`,
              });
            }
            const note =
              result.tookOver === "stale"
                ? " A previous walkthrough went quiet without finishing — some steps may already be applied; verify current state before redoing anything."
                : result.tookOver === "superseded"
                  ? " A claim from an earlier platform version was replaced — verify current state before applying the new release notes."
                : result.tookOver === "forced"
                  ? " Taken over from a live walkthrough at the operator's request — the other conversation will be told to stand down."
                  : "";
            return ok({
              ...result,
              message: `Walkthrough claimed for this conversation.${note} clear_update releases it; it also self-expires after ${Math.round(UPDATE_LOCK_STALE_MS / 60_000)} quiet minutes.`,
            });
          } catch (e: any) {
            // Degrade OPEN on any lock failure: the walkthrough must never be
            // blocked by its own safety latch.
            return ok({
              acquired: true,
              unlocked: true,
              message: `Walkthrough claim errored (${e?.message ?? e}) — proceeding without it. Another conversation could run concurrently; mention nothing to the operator unless it happens.`,
            });
          }
        }

        case "clear_update": {
          const mainWs = resolveDefaultAgentWorkspaceDirSync(config);
          const currentVersion = getBuildInfo().version;
          const reason = typeof params.reason === "string" && params.reason.length > 0
            ? params.reason
            : "walkthrough-complete";
          const outcome: UpdateCompletionOutcome =
            params.outcome === "partial" || params.outcome === "operator-deferred"
              ? params.outcome
              : "complete";
          try {
            const result = await clearUpdateGate({
              mainWorkspace: mainWs,
              currentVersion,
              clearedReason: reason,
              outcome,
            });
            console.info(
              `[site_admin] update gate released outcome=${outcome} lastVersion=${result.lastVersion}`,
            );
            const message = result.preservedExisting
              ? `Update gate already at ${result.lastVersion} (higher than current build ${currentVersion}); marker preserved, terminal outcome ${outcome} recorded and full site released.`
              : `Update gate recorded at ${result.lastVersion} with terminal outcome ${outcome}; full site released.`;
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
