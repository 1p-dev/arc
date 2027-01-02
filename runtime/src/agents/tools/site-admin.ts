/**
 * Tool: site_admin
 *
 * Swiss-army knife for the main agent to manage site configuration:
 * list agents, update agent identity/skills, read config sections, etc.
 *
 * Writes cover the canonical config state: 1p.json plus file-backed
 * per-agent registrations when that storage mode is active.
 */

import * as fs from "fs/promises";
import { isDeepStrictEqual } from "node:util";
import * as path from "path";
import { arcChangeRefusal } from "../../arc-live/pretend-confirm.js";
import { ARC_AGENT_WRITE_REFUSAL } from "../../arc-live/pretend-guard.js";
import { newPretendIds, newPretendIdsNotHeld, pretendProjectIdsOf } from "../../arc-live/pretend.js";
// The config path is resolved lazily through the runtime canon so it honours
// PLAYER_ONE_CONFIG_PATH and PLAYER_ONE_STATE_DIR (k8s tenants put the real file at
// `<state-dir>/1p.json`, NOT `~/.1p/1p.json`). Use the getter
// at every read/write site, never cache the value.
import {
  CHANNEL_EXEC_APPROVALS_LABEL,
  changedChannelExecApprovalsPaths,
  describePermissionChange,
} from "../../canon/exec-permission-modes.js";
import { normalizeLegacyRefsDeep } from "../../canon/legacy-names.js";
import {
  changedOperatorOnlyOutsideRelayPaths,
  normalizeOutsideRelayTargetsValue,
  normalizeTrustedRelayHooksValue,
  OUTSIDE_RELAY_AGENT_WRITE_REFUSAL,
  readCanonicalOutsideRelayTargets,
  readCanonicalTrustedRelayHooks,
  sameOutsideRelayTargets,
  sameTrustedRelayHooks,
  TRUSTED_MAPPING_HOOK_PREFIX,
  TRUSTED_WEBHOOK_HOOK_PREFIX,
  trustedRelayHooksMailConfigRefusals,
  validateTrustedRelayHooksAgainstConfig,
} from "../../canon/outside-relay-targets.js";
import { resolvePlayerOneConfigPath, resolvePlayerOneStateDir } from "../../canon/paths.js";
import { agentFilesMode, readAgentEntryFile, stripAgentsListForDisk } from "../../config/agent-files.js";
import { loadConfig, type PlayerOneConfig } from "../../config/config.js";
import { acquireConfigLock, composeAgentsIntoConfig } from "../../config/mutate.js";
import { isBlockedObjectKey } from "../../config/prototype-keys.js";
import { resolveMainSessionKeyFromConfig } from "../../config/sessions/main-session.runtime.js";
import { ArcSchema } from "../../config/zod-schema.arc.js";
import { CRON_STORE_MOVE_REFUSAL, CRON_STORE_PATH } from "../../cron/store-move-guard.js";
import { readAgentCardName } from "../../flowdown/runtime/agent-card-names.js";
import {
  CONTROL_UI_AGENT_WRITE_REFUSAL,
  changedOperatorOnlyControlUiPaths,
} from "../../gateway/control-ui-agent-write-guard.js";
import { updateGateCurrentVersion } from "../../infra/boot-state.js";
import { emitAgentsUpdated } from "../../infra/domain-events/publishers.js";
import { getPlayerOneBuildInfo } from "../../platform/build-info.js";
import { getProject, getSessionProjectId } from "../../projects/store.js";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import { PUSH_AGENT_WRITE_REFUSAL, changedOperatorOnlyPushPaths } from "../../push/config-write-guard.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import {
  changedOperatorOnlySignedRequestPaths,
  SIGNED_REQUESTS_AGENT_WRITE_REFUSAL,
} from "../../signed-requests/agent-write-guard.js";
import {
  beginUpdateWalkthrough,
  clearUpdateGate,
  UPDATE_LOCK_STALE_MS,
  type UpdateCompletionOutcome,
} from "../../update-gate/index.js";
import { UPDATE_AGENT_WRITE_REFUSAL } from "../../updates/config-write-guard.js";
import { agentNameFrom, isImportedAgentEntry } from "../agent-name.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agent-scope.js";
import {
  CONFIG_ACCOUNT_AGENT_WRITE_REFUSAL,
  newlyNamedConfigAccountPaths,
} from "../auth-profiles/config-account-guard.js";
import {
  PLACEMENT_STOP_AGENT_WRITE_REFUSAL,
  changedOperatorOnlyPlacementStopPaths,
} from "../auth-profiles/placement-stop-guard.js";
import { ROUTER_MOVE_NEEDS_OPERATOR, changedRouterAddressPaths } from "../auth-profiles/router-address-guard.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import { programModelConfigChanges, programModelConfirm } from "../confirm/program-model.js";
import { ENGRAM_AGENT_ID, systemAgentRefusal } from "../policy/system-agents.js";
import { resolveDefaultAgentWorkspaceDirSync } from "../registry/agent-workspace.js";
import {
  describeDefaultAgentSandboxRefusal,
  describeSandboxedAgentMainRefusal,
  describeUnusableSandboxBackend,
  isSandboxEnabled,
  resolveSandboxBackendId,
  type SandboxBackendSettingsInput,
} from "../sandbox/backend-policy.js";
import { getSandboxBackendFactory } from "../sandbox/backend.js";
import { resolveSkillWithContext } from "../skills/resolution.js";
import {
  diffConfig,
  diffUnretainedRequest,
  diffPersistedConfig,
  persistedAgentsById,
  summariseConfigDiff,
  unpersistedAgentIds,
  withoutGeneratedConfigMeta,
  type ConfigDiff,
} from "./config-diff.js";
import { askForAccess } from "./permission-request-tool.js";
import type { OperatorDeviceTurn } from "./policy/operator-devices.js";
import {
  type AgentCardFields,
  agentCardFieldsChanged,
  applyAgentCardFields,
  type PreparedAgentCardFields,
  prepareAgentCardFields,
  takeAgentCardFields,
} from "./site-admin-agent-card.js";
function configPath(): string {
  return resolvePlayerOneConfigPath();
}
function backupDir(): string {
  return path.join(resolvePlayerOneStateDir(), "config-backups");
}

/**
 * Validate a config object against the runtime's Zod schema by writing it
 * to a temporary file and running the SDK's snapshot reader against it.
 *
 * Uses PLAYER_ONE_CONFIG_PATH override so the runtime's reader parses our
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
    const { readConfigFileSnapshotForWrite } = await import("../../config/io.js");

    // Write candidate config to a temp file, owner-only like the config it
    // copies. A stale one from a crashed run may be open, and writeFile's
    // mode applies only to a new file, so remove it first.
    await fs.rm(tmpPath, { force: true });
    await fs.writeFile(tmpPath, JSON.stringify(config, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });

    // Point the config reader at our temp file, and restore it after.
    const origConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    process.env.PLAYER_ONE_CONFIG_PATH = tmpPath;
    try {
      const { snapshot } = await readConfigFileSnapshotForWrite();
      if (snapshot.valid) {
        return null;
      }
      return snapshot.issues.map((i: { path: string; message: string }) =>
        i.path ? `${i.path}: ${i.message}` : i.message,
      );
    } finally {
      if (origConfigPath === undefined) {
        delete process.env.PLAYER_ONE_CONFIG_PATH;
      } else {
        process.env.PLAYER_ONE_CONFIG_PATH = origConfigPath;
      }
    }
  } catch (err) {
    // Schema validator unavailable. Mark this distinctly from real schema
    // errors so the writer can offer the operator a dangerous-override path.
    // The old behaviour silently returned null (treated as valid) which let
    // bad configs land on disk and crash-loop the runtime at next restart.
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[site_admin] config validator unavailable: ${msg}`);
    return [`${VALIDATOR_UNAVAILABLE_PREFIX} ${msg}`];
  } finally {
    // Clean up temp file
    await fs.unlink(tmpPath).catch(() => {});
  }
}

type Action =
  | "list_agents"
  | "get_agent"
  | "update_agent"
  | "get_config"
  | "update_config"
  | "batch"
  | "restart"
  | "clear_update"
  | "begin_update";

type BatchOp =
  | { action: "update_agent"; agentId: string; updates: Record<string, any> }
  | { action: "update_config"; section: string; updates: Record<string, any>; replace?: boolean };

const SiteAdminInput = {
  type: "object",
  required: ["action"],
  properties: {
    action: {
      type: "string",
      enum: [
        "list_agents",
        "get_agent",
        "update_agent",
        "get_config",
        "update_config",
        "batch",
        "restart",
        "clear_update",
        "begin_update",
      ],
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
        name: {
          type: "string",
          description: "The agent's name, shown everywhere and in its own prompt. Kept on its contact card.",
        },
        "identity.name": { type: "string", description: "Same as name (the older spelling)." },
        "identity.emoji": {
          type: "string",
          description: "One emoji shown next to the agent's name. Kept on its contact card. Empty clears it.",
        },
        "identity.avatar": {
          type: "string",
          description:
            "The agent's picture: a file in its workspace (e.g. avatar.png) or a data:image URL. Kept on its contact card, re-encoded.",
        },
        "identity.theme": { type: "string", description: "Theme colour or style." },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Provision skills list (replaces existing).",
        },
        outsideRelayTargets: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "The agent's list of chats that outside messages can reach: canonical agent:<id>:subagent:<id> session keys it may message when an outside turn starts it (a webhook, an email, a contact, another person's phone call, another Arc instance, or a scheduled job one of those set or whose maker isn't recorded; an API app's turn is held to its own session tree), or null to clear the per-agent list. Must be its own update_agent call and always requires operator approval on a confirm card (never written directly).",
        },
        trustedRelayHooks: {
          type: ["array", "null"],
          items: { type: "string" },
          description:
            "Webhook endpoint IDs (whk_...) or non-mail hooks.mappings IDs whose relays from this agent to an approved operator relay target wake the target with its own rights (such as exec, timer, and teammate_send), or null to clear. Hooks carrying email (including mapping:gmail and mail-carrying mappings) cannot be named. Must be its own update_agent call and always requires operator approval on a confirm card (never written directly).",
        },
      },
    },
    section: {
      type: "string",
      description:
        "Top-level config key (for get_config and update_config). e.g. 'gateway', 'tools', 'skills', 'plugins'.",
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
      description:
        "Optional reason string recorded in update-db.json when using clear_update (e.g. 'user-skipped-via-chat'). With confirm: one line on why.",
    },
    confirm: {
      type: "string",
      description: "A confirm token, when the tool asks for one.",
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

/** Save captured pre-write bytes to a date-stamped .bak after a successful write. */
async function backupConfigRaw(current: string | null): Promise<string | null> {
  if (current === null) {
    return null;
  } // nothing to back up (first write)
  // Every copy is a whole config, so the folder and each copy are owner-only.
  // Other users on the machine must not read old configs, and a 0775 folder of
  // 0664 copies let them (the retired per-agent runtime principals could
  // traverse the state dir). mkdir's mode applies only to a new
  // folder, so the chmod closes one an older build left open.
  await fs.mkdir(backupDir(), { recursive: true, mode: 0o700 });
  await fs.chmod(backupDir(), 0o700).catch(() => {
    // best-effort: a folder this user does not own keeps its mode
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(backupDir(), `player-one.${stamp}.bak.json`);
  await fs.writeFile(dest, current, { encoding: "utf-8", mode: 0o600 });
  // Keep the ring bounded; ISO names sort chronologically.
  try {
    const entries = (await fs.readdir(backupDir()))
      .filter((f) => f.startsWith("player-one.") && f.endsWith(".bak.json"))
      .toSorted();
    for (let i = 0; i < entries.length - 30; i++) {
      await fs.unlink(path.join(backupDir(), entries[i])).catch(() => {});
    }
  } catch {
    /* best effort */
  }
  return dest;
}

export type WriteConfigResult = {
  /** Combined persisted-state diff (1p.json plus per-agent files). */
  diff: ConfigDiff;
  /** Physical 1p.json diff and size-loss signal. */
  configDiff: ConfigDiff;
  /** Logical per-agent registration diff (file-backed where enabled). */
  agentDiff: ConfigDiff;
  /** Backup of 1p.json only; agent files are verified by read-back. */
  backup: string | null;
  backupScope: "1p.json" | null;
};

type WriteFailureDetails = {
  persisted: boolean | "unknown";
  liveApplied: boolean | "unknown";
  diffUnavailable?: boolean;
  backup?: string | null;
  backupScope?: "1p.json" | null;
  result?: WriteConfigResult;
};

class WriteConfigFailure extends Error {
  constructor(
    message: string,
    readonly details: WriteFailureDetails,
  ) {
    super(message);
    this.name = "WriteConfigFailure";
  }
}

type WriteFailurePayload = {
  error: "write_failed";
  message: string;
  persisted?: boolean | "unknown";
  liveApplied?: boolean | "unknown";
  diffUnavailable?: boolean;
  diff?: ConfigDiff;
  configDiff?: ConfigDiff;
  agentDiff?: ConfigDiff;
  backup?: string | null;
  backupScope?: "1p.json" | null;
};

function writeFailurePayload(error: unknown): WriteFailurePayload {
  const payload: WriteFailurePayload = {
    error: "write_failed",
    message: error instanceof Error ? error.message : String(error),
  };
  if (!(error instanceof WriteConfigFailure)) {
    return payload;
  }
  const { result, ...details } = error.details;
  return { ...payload, ...details, ...result };
}

/**
 * Write config safely (#73). Validates the candidate against the runtime's Zod
 * schema first (live file untouched on failure), then under a cross-process
 * lock: snapshots the live file to a date-stamped .bak, writes atomically
 * (temp file + rename, so a crash or race never leaves trailing garbage), and
 * returns the before→after diff (incl. a size-drop alert) for the caller to
 * surface. No separate diff tool needed.
 */
async function writeConfig(
  config: Record<string, any>,
  opts?: { confirmedDangerouslySkipValidation?: boolean },
  baseConfig?: Record<string, any>,
): Promise<WriteConfigResult> {
  // Every write of this tool passes here, whichever action made it.
  const namedAccounts = baseConfig ? newlyNamedConfigAccountPaths(baseConfig, config) : [];
  if (namedAccounts.length > 0) {
    throw new Error(`${CONFIG_ACCOUNT_AGENT_WRITE_REFUSAL} (${namedAccounts.join(", ")}). Nothing was written.`);
  }
  const issues = await validateConfig(config);
  if (issues && issues.length > 0) {
    const validatorUnavailable = issues.length === 1 && issues[0].startsWith(VALIDATOR_UNAVAILABLE_PREFIX);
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
      throw new Error(`Config validation failed (live config not modified):\n${issues.join("\n")}`);
    }
  }

  const release = await acquireConfigLock(5000, "site-admin");
  let operationError: unknown;
  let writeCompleted = false;
  let completedResult: WriteConfigResult | undefined;
  let releaseAttempted = false;
  const releaseLock = async () => {
    if (releaseAttempted) {
      return;
    }
    releaseAttempted = true;
    await release();
  };
  try {
    const [{ readConfigFileSnapshotForWrite, writeConfigFile }, { isConfigWriteConflictError }] = await Promise.all([
      import("../../config/io.js"),
      import("../../config/write-transaction.js"),
    ]);
    const baseline = await readConfigFileSnapshotForWrite();
    let before: Record<string, any> = {};
    let beforeRaw: string | null = null;
    try {
      beforeRaw = await fs.readFile(configPath(), "utf-8");
      before = JSON.parse(beforeRaw);
    } catch {
      before = {}; // first write or unreadable -- diff against empty
    }

    const currentEngram = findAgent(composeAgentsIntoConfig(before), ENGRAM_AGENT_ID);
    const nextEngram = findAgent(config, ENGRAM_AGENT_ID);
    const routesToEngram =
      Array.isArray(config.bindings) &&
      config.bindings.some(
        (binding: { agentId?: unknown }) =>
          typeof binding?.agentId === "string" && binding.agentId.trim().toLowerCase() === ENGRAM_AGENT_ID,
      );
    if (!isDeepStrictEqual(nextEngram, currentEngram) || routesToEngram) {
      throw new Error(
        "protected_system_agent: Engram's agent configuration and channel bindings are fixed; configure only its Model Router rule",
      );
    }

    const beforeComposed = composeAgentsIntoConfig(before);
    if (baseConfig) {
      const concurrent = diffPersistedConfig({
        beforeRoot: withoutGeneratedConfigMeta(stripAgentsListForDisk(baseConfig)),
        beforeComposed: baseConfig,
        afterRoot: withoutGeneratedConfigMeta(stripAgentsListForDisk(before)),
        afterComposed: beforeComposed,
      });
      if (concurrent.diff.changeCount > 0 || concurrent.configDiff.changeCount > 0) {
        const result: WriteConfigResult = {
          ...concurrent,
          backup: null,
          backupScope: null,
        };
        throw new WriteConfigFailure(
          `concurrent_config_change: persisted state changed after site_admin read it; refusing to overwrite those changes. Retry from a fresh read. Changes since read: ${summariseWriteResult(result)}.`,
          {
            persisted: false,
            liveApplied: false,
            result,
          },
        );
      }
    }
    const intended = diffPersistedConfig({
      beforeRoot: stripAgentsListForDisk(before),
      beforeComposed,
      afterRoot: stripAgentsListForDisk(config),
      afterComposed: config,
    });
    const intendedRootDiff = diffConfig(
      withoutGeneratedConfigMeta(stripAgentsListForDisk(before)),
      withoutGeneratedConfigMeta(stripAgentsListForDisk(config)),
    );
    if (intendedRootDiff.changeCount === 0 && intended.agentDiff.changeCount === 0) {
      console.log("[site_admin] config unchanged; skipped backup and write");
      return noWriteResult(beforeComposed);
    }
    // Persist via Player One's writeConfigFile rather than a raw atomic write so
    // the change is visible to the RUNNING runtime immediately -- not just on
    // disk until a restart. writeConfigFile writes atomically to the resolved
    // config path (the real file under $PLAYER_ONE_STATE_DIR) AND re-pins the
    // in-process runtime config snapshot. A raw file write leaves the edit invisible to the
    // live runtime because loadConfig() serves a pinned snapshot and the
    // config-file watcher does not fire on k8s volumes (atomic writes onto
    // /data/state deliver no fs events). `config` is the full disk-read config,
    // so the merge never drops agents a stale snapshot is missing; SecretRefs
    // are preserved on disk.
    let writeError: unknown;
    try {
      await writeConfigFile(config, {
        ...baseline.writeOptions,
        configWriteLease: release.lease,
        writerLabel: "tool/site-admin",
      });
      writeCompleted = true;
    } catch (error) {
      writeError = error;
    }
    if (isConfigWriteConflictError(writeError)) {
      const result = noWriteResult(beforeComposed);
      throw new WriteConfigFailure(
        "concurrent_config_change: persisted state changed after site_admin read it; refusing to overwrite those changes. Retry from a fresh read.",
        {
          persisted: false,
          liveApplied: false,
          result,
        },
      );
    }
    const backup = writeError ? null : await backupConfigRaw(beforeRaw);

    // Report the ACTUAL post-write state, not the requested candidate. In the
    // default files-only layout, 1p.json intentionally has no agents.list
    // and the authoritative entries live under agents/<id>/agent.json. Reading
    // both surfaces back is what makes an agent-only write visible in the diff,
    // while keeping the root-file size-loss check that fixed #146.
    let after: Record<string, any>;
    try {
      after = JSON.parse(await fs.readFile(configPath(), "utf-8"));
    } catch (error) {
      throw new WriteConfigFailure(
        `post_write_verification_failed: could not read persisted config, so the actual diff is unavailable: ${error instanceof Error ? error.message : String(error)}`,
        {
          persisted: "unknown",
          liveApplied: writeError ? false : "unknown",
          diffUnavailable: true,
          backup,
          backupScope: backup ? "1p.json" : null,
        },
      );
    }
    const afterComposed = composeAgentsIntoConfig(after);
    const expectedRoot = stripAgentsListForDisk(config);
    const actualRoot = stripAgentsListForDisk(after);
    // A ref under a pre-rename provider (`easy`) is the same ref as one under
    // `player-one`, and the two meet here. The call's arguments were read as
    // `player-one` before the tool saw them (`tool-arguments.ts`), while a write
    // leaves a ref it did not change as the file spells it (ruling 45: stored
    // text is never rewritten). Judge retention on the state as the loader reads
    // it, with the one reader that owns the mapping, so an unchanged ref is not a
    // lost write (#81). Only the retention checks read this way: the diff reported
    // to the caller stays what the file holds.
    const asLoaded = normalizeLegacyRefsDeep;
    // Not a symmetric diff: the writer legitimately adds what the candidate
    // never carried (schema defaults on a newly created object), and reporting
    // that as a failed write makes a correct change look lost (#455).
    const rootMismatch = diffUnretainedRequest({
      before: asLoaded(withoutGeneratedConfigMeta(stripAgentsListForDisk(before))),
      expected: asLoaded(withoutGeneratedConfigMeta(expectedRoot)),
      actual: asLoaded(withoutGeneratedConfigMeta(actualRoot)),
    });
    let unpersisted: string[];
    if (agentFilesMode() === "off") {
      unpersisted = unpersistedAgentIds({
        beforeComposed: asLoaded(beforeComposed),
        expectedComposed: asLoaded(config),
        actualComposed: asLoaded(afterComposed),
      });
    } else {
      const beforeAgents = persistedAgentsById(asLoaded(beforeComposed));
      const expectedAgents = persistedAgentsById(asLoaded(config));
      const intendedAgentIds = new Set([...Object.keys(beforeAgents), ...Object.keys(expectedAgents)]);
      unpersisted = [...intendedAgentIds]
        .filter((id) => diffConfig(beforeAgents[id], expectedAgents[id]).changeCount > 0)
        .filter((id) => diffConfig(asLoaded(readAgentEntryFile(id)), expectedAgents[id]).changeCount > 0)
        .toSorted();
    }
    const persisted = diffPersistedConfig({
      beforeRoot: stripAgentsListForDisk(before),
      beforeComposed,
      afterRoot: actualRoot,
      afterComposed,
    });
    const result: WriteConfigResult = {
      ...persisted,
      backup,
      backupScope: backup ? "1p.json" : null,
    };
    const failures: string[] = [];
    if (writeError) {
      failures.push(
        `writeConfigFile failed after the write began: ${writeError instanceof Error ? writeError.message : textFromUnknown(writeError)}`,
      );
    }
    if (rootMismatch.changeCount > 0) {
      failures.push(`1p.json did not retain the requested state (${summariseConfigDiff(rootMismatch)})`);
    }
    if (unpersisted.length > 0) {
      failures.push(`authoritative agent state did not retain the requested change for: ${unpersisted.join(", ")}`);
    }
    if (failures.length > 0) {
      const didPersist =
        result.diff.changeCount > 0 || result.configDiff.changeCount > 0 || result.agentDiff.changeCount > 0;
      const failureKind = didPersist ? "partial_write" : "write_failed_without_persistence";
      throw new WriteConfigFailure(
        `${failureKind}: ${failures.join("; ")}. Actual persisted result: ${summariseWriteResult(result)}.`,
        {
          persisted: didPersist,
          liveApplied: writeError ? false : "unknown",
          result,
        },
      );
    }

    const persistedSummary = summariseWriteResult(result);
    completedResult = result;
    try {
      await releaseLock();
    } catch (error) {
      // The running gateway takes the write after the lock is released
      // (`writeConfigFile` defers its runtime refresh), so a refresh failure
      // arrives here rather than from the write: persisted, not live.
      if (isRuntimeRefreshFailure(error)) {
        throw new WriteConfigFailure(
          `partial_write: the config was written but the running gateway did not take it: ${error.message}. Actual persisted result: ${persistedSummary}.`,
          {
            persisted: true,
            liveApplied: false,
            result,
          },
        );
      }
      throw new WriteConfigFailure(
        "post_commit_lock_finalization_failed: config was written and applied, but the outer config lock could not be finalized; do not repeat the write blindly.",
        {
          persisted: true,
          liveApplied: true,
          result,
        },
      );
    }
    console.log(`[site_admin] config written (${persistedSummary})${backup ? ` backup=${path.basename(backup)}` : ""}`);
    return result;
  } catch (error) {
    operationError = error;
    throw error;
  } finally {
    try {
      await releaseLock();
    } catch (error) {
      if (operationError === undefined) {
        if (writeCompleted) {
          // oxlint-disable-next-line no-unsafe-finally -- guarded on `operationError === undefined`, so no original error is replaced.
          throw new WriteConfigFailure(
            "post_commit_lock_finalization_failed: config was written and applied, but the outer config lock could not be finalized; do not repeat the write blindly.",
            {
              persisted: true,
              liveApplied: true,
              result: completedResult,
            },
          );
        }
        // oxlint-disable-next-line no-unsafe-finally -- same guard: the try succeeded, so this is the only error there is.
        throw error;
      }
    }
  }
}

/** `config/io.ts`'s ConfigRuntimeRefreshError, by name: this module imports io lazily. */
function isRuntimeRefreshFailure(error: unknown): error is Error {
  return error instanceof Error && error.name === "ConfigRuntimeRefreshError";
}

function summariseWriteResult(result: Pick<WriteConfigResult, "diff" | "configDiff">): string {
  if (!result.configDiff.suspiciousShrink) {
    return summariseConfigDiff(result.diff);
  }
  const summary = summariseConfigDiff(
    result.diff.suspiciousShrink ? { ...result.diff, suspiciousShrink: false } : result.diff,
  );
  return `${summary} ⚠️ 1p.json size dropped ${result.configDiff.bytesBefore}→${result.configDiff.bytesAfter} bytes (possible data loss)`;
}

function noWriteResult(config: Record<string, any>): WriteConfigResult {
  const root = stripAgentsListForDisk(config);
  const persisted = diffPersistedConfig({
    beforeRoot: root,
    beforeComposed: config,
    afterRoot: root,
    afterComposed: config,
  });
  return { ...persisted, backup: null, backupScope: null };
}

function findAgent(config: Record<string, any>, agentId: string): Record<string, any> | null {
  const list = config?.agents?.list;
  if (!Array.isArray(list)) {
    return null;
  }
  return list.find((a: any) => a.id === agentId) ?? null;
}

function summariseAgent(a: Record<string, any>): Record<string, any> {
  // Its name, emoji and picture are its contact card's.
  const card = readAgentCardName(a.id);
  return {
    id: a.id,
    name: agentNameFrom({ agentId: a.id, card }),
    emoji: card?.emoji ?? "",
    avatar: card?.avatarRef ?? "",
    domain: a.domain ?? "",
    skills: a.skills ?? [],
    workspace: a.workspace ?? "",
    model: a.model?.primary || null,
  };
}

// Keys allowed by the 1p.json AgentEntrySchema (.strict()).
// Nested paths (e.g. "identity.emoji") are allowed when the root key is here.
const ALLOWED_AGENT_KEYS = new Set([
  "id",
  "default",
  "name",
  "workspace",
  "agentDir",
  "model",
  "thinkingDefault",
  "reasoningDefault",
  "fastModeDefault",
  "skills",
  "humanDelay",
  "heartbeat",
  "identity",
  "groupChat",
  "subagents",
  "sandbox",
  "params",
  "runtime",
  "emoji",
]);

const TOOL_POLICY_AUTHORITY_MESSAGE =
  "Per-agent tool policy is operator-managed in Agents > Advanced > Tools. " +
  "site_admin cannot change tools or tools.*; the canonical writer is agent.tools.set.";

function agentToolPolicyUpdateKeys(updates: Record<string, any>): string[] {
  return Object.keys(updates).filter((key) => key === "tools" || key.startsWith("tools."));
}

function outsideRelayTargetsUpdateKeys(updates: Record<string, any>): string[] {
  return Object.keys(updates).filter((key) => key === "outsideRelayTargets" || key.startsWith("outsideRelayTargets."));
}

function trustedRelayHooksUpdateKeys(updates: Record<string, any>): string[] {
  return Object.keys(updates).filter((key) => key === "trustedRelayHooks" || key.startsWith("trustedRelayHooks."));
}

/**
 * Look up short human-readable labels for each requested trusted hook ID so the
 * operator confirm card names the endpoint or mapping path/agent, not only the
 * opaque ID (T-1210 D1). Best-effort: omits any label whose source isn't found.
 */
async function resolveTrustedRelayHookLabels(
  config: Record<string, any>,
  hooks: readonly string[] | null,
): Promise<Record<string, string> | undefined> {
  if (!hooks || hooks.length === 0) {
    return undefined;
  }
  const labels: Record<string, string> = {};
  const needsRegistry = hooks.some((id) => id.startsWith(TRUSTED_WEBHOOK_HOOK_PREFIX));
  let getEndpointById: ((id: string) => { name?: string; target?: Record<string, unknown> } | null) | undefined;
  if (needsRegistry) {
    try {
      const mod = await import("../../infra/webhook-endpoints.js");
      getEndpointById = mod.getEndpointById;
    } catch {
      getEndpointById = undefined;
    }
  }
  const mappings: Array<Record<string, any>> = Array.isArray(config?.hooks?.mappings) ? config.hooks.mappings : [];
  for (const hookId of hooks) {
    if (hookId.startsWith(TRUSTED_WEBHOOK_HOOK_PREFIX) && getEndpointById) {
      const endpointId = hookId.slice(TRUSTED_WEBHOOK_HOOK_PREFIX.length);
      try {
        const ep = getEndpointById(endpointId);
        if (ep?.name) {
          const agent =
            typeof ep.target?.agentId === "string" && ep.target.agentId.trim()
              ? `, agent ${ep.target.agentId.trim()}`
              : "";
          const raw = `webhook /webhooks/${ep.name}${agent}`
            .replace(/[\r\n]+/gu, " ")
            .trim()
            .slice(0, 160);
          if (raw) {
            labels[hookId] = raw;
          }
        }
      } catch {
        // Ignore unavailable registry DB in unit tests; card still displays the exact ID.
      }
      continue;
    }
    if (hookId.startsWith(TRUSTED_MAPPING_HOOK_PREFIX)) {
      const mappingId = hookId.slice(TRUSTED_MAPPING_HOOK_PREFIX.length);
      const entry = mappings.find((item) => typeof item?.id === "string" && item.id.trim() === mappingId);
      if (entry) {
        const matchPath =
          typeof entry.match?.path === "string" && entry.match.path.trim()
            ? `/hooks/${entry.match.path.trim().replace(/^\/+/u, "")}`
            : undefined;
        const agent =
          typeof entry.agentId === "string" && entry.agentId.trim() ? `agent ${entry.agentId.trim()}` : undefined;
        const details = [matchPath, agent].filter(Boolean).join(", ");
        const raw = (details ? `mapping ${details}` : `mapping ${mappingId}`)
          .replace(/[\r\n]+/gu, " ")
          .trim()
          .slice(0, 160);
        if (raw) {
          labels[hookId] = raw;
        }
      }
    }
  }
  return Object.keys(labels).length > 0 ? labels : undefined;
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
// (no runtime restart, no page refresh). Used to give the agent an accurate
// "applied live" vs "restart may be needed" message after update_agent.
const LIVE_AGENT_FIELDS = new Set([
  "name",
  "emoji",
  "identity.name",
  "identity.emoji",
  "identity.avatar",
  "identity.theme",
]);

function applyUpdates(agent: Record<string, any>, updates: Record<string, any>): string[] {
  const changed: string[] = [];

  for (const [key, value] of Object.entries(updates)) {
    if (value === undefined || value === null) {
      continue;
    }
    // A prototype key anywhere in the path would walk onto Object.prototype
    // ("__proto__.x" assigned x on every object in the gateway). No agent
    // field is spelt that way, so the key is never applied.
    if (key.split(".").some((part) => isBlockedObjectKey(part))) {
      continue;
    }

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
      if (!isDeepStrictEqual(target[leaf], value)) {
        target[leaf] = value;
        changed.push(key);
      }
    } else {
      // Top-level field
      if (!isDeepStrictEqual(agent[key], value)) {
        agent[key] = value;
        changed.push(key);
      }
    }
  }

  return changed;
}

/**
 * Resolve-and-refuse for a sandbox this tool is about to write (#715).
 *
 * Runs on the sandbox as it will BE after the update, not on the patch: an
 * update that sets only `sandbox.mode` inherits the backend and ssh target
 * already on the entry, and judging the patch alone would miss a
 * sandbox that cannot run.
 *
 * Unlike the config-validation layer, this runs inside a live gateway, so the
 * backend registry is populated and "is this backend one we can actually run"
 * is a real question here. That knowledge is passed IN rather than duplicated,
 * so both callers refuse with the same sentences.
 */
function resolveSandboxWriteForAgent(
  config: Record<string, any>,
  agentId: string,
  agent: Record<string, any>,
  safeUpdates: Record<string, any>,
): { ok: true; recordBackend?: string } | { ok: false; message: string } {
  const touchesSandbox = Object.keys(safeUpdates).some((key) => key === "sandbox" || key.startsWith("sandbox."));
  // Making an agent the main one is the same rule as jailing the main one
  // (#717), seen from the other side, so it is judged here, on the sandbox the
  // agent will have once the update lands.
  const makesMain = safeUpdates.default === true;
  if (!touchesSandbox && !makesMain) {
    return { ok: true };
  }
  // The entry as it will be once these updates land.
  const projected: Record<string, any> = JSON.parse(JSON.stringify(agent ?? {}));
  applyUpdates(projected, safeUpdates);
  const sandbox = projected.sandbox as SandboxBackendSettingsInput | undefined;
  if (!isSandboxEnabled(sandbox)) {
    return { ok: true };
  }
  // #717: jailing the default agent leaves the instance with no agent that can
  // administer it. `resolveDefaultAgentId` is the canonical resolver (the
  // entry's own `default` flag, else the first entry); `agents.default` is a
  // legacy field kept in the test the way `agent_delete` keeps it, so a config
  // that still carries one is not judged by a different rule than it runs by.
  const isDefaultAgent =
    resolveDefaultAgentId(config as PlayerOneConfig) === agentId || config?.agents?.default === agentId;
  if (isDefaultAgent) {
    return {
      ok: false,
      message: describeDefaultAgentSandboxRefusal({ sandbox, agentId, configPath: "sandbox" }) ?? "",
    };
  }
  if (makesMain) {
    return { ok: false, message: describeSandboxedAgentMainRefusal(agentId) };
  }
  const message = describeUnusableSandboxBackend({
    sandbox,
    configPath: "sandbox",
    isBackendRegistered: (backendId) => getSandboxBackendFactory(backendId) !== null,
  });
  if (message) {
    return { ok: false, message };
  }
  // Usable, but implicit: record the backend it resolved to so the config
  // describes itself and cannot be re-pointed by a later change of default.
  const named = typeof sandbox?.backend === "string" && sandbox.backend.trim().length > 0;
  return named ? { ok: true } : { ok: true, recordBackend: resolveSandboxBackendId(sandbox) };
}

/**
 * The skill names an update_agent op would add to the agent's `skills` that
 * resolve to nothing, asked of the runtime's load-time resolver in the agent's
 * own context. The write is refused on any (#899), as agent_create refuses
 * them. A name the agent already declares is not asked about: the Skills tab
 * and the load-miss warning report it, and refusing it here would block every
 * other edit to the list, including the one that removes it.
 */
export async function unresolvedAddedSkills(
  config: Record<string, any>,
  agentId: string,
  updates: Record<string, any> | undefined,
): Promise<string[]> {
  const agent = agentId ? findAgent(config, agentId) : null;
  if (!agent || !updates) {
    return [];
  }
  const requested: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (key === "skills" && Array.isArray(value)) {
      requested.push(...value.filter((name): name is string => typeof name === "string"));
    } else if (key.startsWith("skills.") && typeof value === "string") {
      requested.push(value);
    }
  }
  const declared = new Set(Array.isArray(agent.skills) ? agent.skills : []);
  const workspaceDir = resolveAgentWorkspaceDir(config as PlayerOneConfig, agentId);
  const unresolved: string[] = [];
  for (const name of new Set(requested)) {
    if (declared.has(name)) {
      continue;
    }
    if (!(await resolveSkillWithContext(name, { agentId, workspaceDir }))) {
      unresolved.push(name);
    }
  }
  return unresolved;
}

function unresolvedSkillsMessage(unresolved: string[]): string {
  return `No skill named ${unresolved.map((name) => `'${name}'`).join(", ")} exists on this instance, so nothing was changed. Use the exact name skills_search returns.`;
}

/**
 * Check the card fields an update took out and read the picture they name,
 * before the config write: a refusal changes nothing.
 */
async function prepareCardFields(
  config: Record<string, unknown>,
  agentId: string,
  card: AgentCardFields | undefined,
): Promise<{ ok: true; prepared?: PreparedAgentCardFields } | { ok: false; error: string; message: string }> {
  if (!card) {
    return { ok: true };
  }
  const prepared = await prepareAgentCardFields(card, resolveAgentWorkspaceDir(config as PlayerOneConfig, agentId));
  return prepared.ok ? { ok: true, prepared: prepared.prepared } : prepared;
}

/**
 * Apply the card fields `applyAgentOp` took out, after the config write they
 * rode with. Answers a refusal's message (a picture that does not decode),
 * which the caller reports beside what was written.
 */
async function applyCardFields(
  config: Record<string, unknown>,
  agentId: string,
  prepared: PreparedAgentCardFields | undefined,
): Promise<string | undefined> {
  if (!prepared) {
    return undefined;
  }
  const kind = isImportedAgentEntry(findAgent(config, agentId) ?? undefined) ? "external" : "team";
  const applied = await applyAgentCardFields(agentId, prepared, kind);
  return applied.ok ? undefined : applied.message;
}

/** Apply an update_agent operation to the in-memory config. Returns a result summary. */
export function applyAgentOp(
  config: Record<string, any>,
  agentId: string,
  updates: Record<string, any>,
):
  | { ok: true; agentId: string; changed: string[]; rejected: string[]; card?: AgentCardFields }
  | { ok: false; error: string; message: string } {
  if (!agentId) {
    return { ok: false, error: "missing_param", message: "agentId is required" };
  }
  if (!updates || Object.keys(updates).length === 0) {
    return { ok: false, error: "missing_param", message: "updates is required and must not be empty" };
  }
  const agent = findAgent(config, agentId);
  if (!agent) {
    return { ok: false, error: "agent_not_found", message: `No agent with id '${agentId}'` };
  }
  if (agentId === "engram") {
    return {
      ok: false,
      error: "protected_system_agent",
      message:
        "Engram's system identity, workspace, prompt and tool configuration are fixed. Set its model through Model Routing.",
    };
  }

  // Per-agent tool policy has one authority: agent.tools.set (the Advanced >
  // Tools UI). A dotted path is a wholesale array assignment here, so allowing
  // even one tools.* field can silently erase the agent's complete role policy.
  // Reject the whole operation before applying any otherwise-safe field.
  const toolPolicyKeys = agentToolPolicyUpdateKeys(updates);
  if (toolPolicyKeys.length > 0) {
    return toolPolicyAuthorityError(toolPolicyKeys);
  }

  // The name, emoji and picture are the agent's contact card's: taken out of
  // the payload here and applied once the config write landed.
  const taken = takeAgentCardFields(updates);
  if (!taken.ok) {
    return taken;
  }
  const cardChanges = agentCardFieldsChanged(agentId, taken.card);
  const rejected: string[] = [];
  const safeUpdates: Record<string, any> = {};
  for (const [key, value] of Object.entries(taken.updates)) {
    const rootKey = key.includes(".") ? key.split(".")[0] : key;
    if (ALLOWED_AGENT_KEYS.has(rootKey)) {
      safeUpdates[key] = value;
    } else {
      rejected.push(key);
    }
  }
  // `default: true` is how an agent is made the main one, and a system agent
  // never is. (A sandboxed one is refused below, with the sandbox rules.)
  const systemRefusal = safeUpdates.default === true ? systemAgentRefusal(agentId, "make_main") : null;
  if (systemRefusal) {
    return { ok: false, ...systemRefusal };
  }
  const sandboxWrite = resolveSandboxWriteForAgent(config, agentId, agent, safeUpdates);
  if (!sandboxWrite.ok) {
    return { ok: false, error: "unusable_sandbox", message: sandboxWrite.message };
  }
  if (sandboxWrite.recordBackend) {
    safeUpdates["sandbox.backend"] = sandboxWrite.recordBackend;
  }
  const changed = [...cardChanges, ...applyUpdates(agent, safeUpdates)];
  // The card's fields are handed back whenever any was asked for, so a batch
  // can take the last of each per agent; `changed` names one only when it
  // moves the card.
  const asked = Object.keys(taken.card).length > 0;
  return { ok: true, agentId, changed, rejected, ...(asked ? { card: taken.card } : {}) };
}

/**
 * Apply an update_config operation to the in-memory config. Returns a result summary.
 *
 * `updated` lists only keys whose values changed, `unchanged` keys already equal
 * to the requested values, and `skipped` null/absent values this writer ignores.
 * Reporting every supplied key as updated regardless of what happened let a failed
 * removal read as a success: a `{slack: null}` teardown returned `updated: ["slack"]`
 * with a zero-change diff while the key sat untouched on disk (2026-08-09).
 */
export function applyConfigOp(
  config: Record<string, any>,
  section: string,
  updates: Record<string, any>,
  replace = false,
  opts?: { arcConfirmed?: boolean },
):
  | { ok: true; section: string; updated: string[]; unchanged: string[]; skipped: string[] }
  | { ok: false; error: string; message: string } {
  if (!section) {
    return { ok: false, error: "missing_param", message: "section is required" };
  }
  if (!updates || Object.keys(updates).length === 0) {
    return { ok: false, error: "missing_param", message: "updates is required and must not be empty" };
  }
  if (section === "agents") {
    return {
      ok: false,
      error: "use_update_agent",
      message: "Use update_agent for agent changes, not update_config with section='agents'.",
    };
  }
  if (section === "meta") {
    return {
      ok: false,
      error: "generated_config_metadata",
      message:
        "The gateway owns meta.lastTouchedAt and meta.lastTouchedVersion; they are stamped automatically on every real config write and cannot be set with site_admin.",
    };
  }

  // A prototype key as a section or a key is an assignment onto an object's
  // prototype (`config["__proto__"][key] = value` polluted Object.prototype in
  // the gateway process). The schema never has one, so it is refused before
  // anything is touched.
  if (isBlockedObjectKey(section) || Object.keys(updates).some((key) => isBlockedObjectKey(key))) {
    return { ok: false, error: "invalid_param", message: "That section or key is not a config key." };
  }
  if (section === "signedRequests") {
    return {
      ok: false,
      error: "operator_only",
      message: `Refusing update_config: ${SIGNED_REQUESTS_AGENT_WRITE_REFUSAL}.`,
    };
  }
  if (section === "update") {
    return {
      ok: false,
      error: "operator_only",
      message: `Refusing update_config: ${UPDATE_AGENT_WRITE_REFUSAL}.`,
    };
  }
  // Which projects are pretend is the operator's (`arc-live/pretend-guard.ts`); a single update_config on it asks for a
  // confirm first (`arc-live/pretend-confirm.ts`), and no batch makes it.
  if (section === "arc" && !opts?.arcConfirmed) {
    return { ok: false, error: "operator_only", message: `Refusing update_config: ${ARC_AGENT_WRITE_REFUSAL}.` };
  }
  // Where the scheduler keeps its jobs is the operator's (`cron/store-move-guard.ts`).
  if (section === "cron" && Object.hasOwn(updates, "store")) {
    return {
      ok: false,
      error: "operator_only",
      message: `Refusing update_config: ${CRON_STORE_MOVE_REFUSAL} (${CRON_STORE_PATH}).`,
    };
  }

  // Agents never change permissions (section 9 of agent-permission-modes.md):
  // a channel's exec-approval settings stay the operator's.
  const channelsBefore = section === "channels" ? structuredClone(config.channels) : undefined;
  // Nor an MCP server bound to a signed-request destination.
  const mcpBefore = section === "mcp" ? structuredClone(config.mcp) : undefined;
  // Nor which code runs in the operator's browser (`gateway/control-ui-agent-write-guard.ts`), nor where phone
  // notifications go (`push/config-write-guard.ts`), nor trusted hook mappings (`canon/outside-relay-targets.ts`).
  const gatewayBefore = section === "gateway" ? structuredClone(config.gateway) : undefined;
  const hooksBefore = section === "hooks" ? structuredClone(config.hooks) : undefined;
  // Nor how full a paid account may get before it takes no new session (`auth-profiles/placement-stop-guard.ts`).
  const authBefore = section === "auth" ? structuredClone(config.auth) : undefined;
  // Nor where a connected router's calls go (`auth-profiles/router-address-guard.ts`).
  const addressBefore = section === "models" || section === "plugins" ? structuredClone(config[section]) : undefined;

  const updated: string[] = [];
  const unchanged: string[] = [];
  const skipped: string[] = [];

  const existing = config[section];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    for (const [key, value] of Object.entries(updates)) {
      // A null or absent value is IGNORED, never deleted: update_config has no
      // removal path. The runtime's config.patch is RFC 7386 and DOES delete on
      // null, so the two writers disagree -- record the skip rather than let the
      // caller believe the key was written.
      if (value === undefined || value === null) {
        skipped.push(key);
        continue;
      }
      const prev = existing[key];
      if (isDeepStrictEqual(prev, value)) {
        unchanged.push(key);
        continue;
      }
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
    if (updated.length > 0) {
      config[section] = fresh;
    }
  }

  // Every supplied value was null/absent, so the call asked for nothing this writer
  // can do -- almost always an attempted deletion. Refuse loudly instead of taking a
  // backup, writing an identical file and reporting success.
  if (updated.length === 0 && unchanged.length === 0) {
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

  if (section === "channels") {
    const changed = changedChannelExecApprovalsPaths({ channels: channelsBefore }, config);
    if (changed.length > 0) {
      if (channelsBefore === undefined) {
        delete config.channels;
      } else {
        config.channels = channelsBefore;
      }
      return {
        ok: false,
        error: "permission_authority",
        message: `Refusing update_config: ${describePermissionChange(`${CHANNEL_EXEC_APPROVALS_LABEL} (${changed.join(", ")})`)}.`,
      };
    }
  }

  if (section === "mcp") {
    const changed = changedOperatorOnlySignedRequestPaths({ mcp: mcpBefore }, { mcp: config.mcp });
    if (changed.length > 0) {
      if (mcpBefore === undefined) {
        delete config.mcp;
      } else {
        config.mcp = mcpBefore;
      }
      return {
        ok: false,
        error: "operator_only",
        message: `Refusing update_config: ${SIGNED_REQUESTS_AGENT_WRITE_REFUSAL} (${changed.join(", ")}).`,
      };
    }
  }

  if (section === "gateway") {
    const controlUi = changedOperatorOnlyControlUiPaths({ gateway: gatewayBefore }, { gateway: config.gateway });
    // Nor where phone notifications go, or whether they may quote a message (`push/config-write-guard.ts`).
    const push = changedOperatorOnlyPushPaths({ gateway: gatewayBefore }, { gateway: config.gateway });
    if (controlUi.length > 0 || push.length > 0) {
      if (gatewayBefore === undefined) {
        delete config.gateway;
      } else {
        config.gateway = gatewayBefore;
      }
      const refusal = controlUi.length > 0 ? CONTROL_UI_AGENT_WRITE_REFUSAL : PUSH_AGENT_WRITE_REFUSAL;
      return {
        ok: false,
        error: "operator_only",
        message: `Refusing update_config: ${refusal} (${[...controlUi, ...push].join(", ")}).`,
      };
    }
  }

  if (section === "auth") {
    const changed = changedOperatorOnlyPlacementStopPaths({ auth: authBefore }, { auth: config.auth });
    if (changed.length > 0) {
      if (authBefore === undefined) {
        delete config.auth;
      } else {
        config.auth = authBefore;
      }
      return {
        ok: false,
        error: "operator_only",
        message: `Refusing update_config: ${PLACEMENT_STOP_AGENT_WRITE_REFUSAL} (${changed.join(", ")}).`,
      };
    }
  }

  if (section === "models" || section === "plugins") {
    const changed = changedRouterAddressPaths({ [section]: addressBefore }, { [section]: config[section] });
    if (changed.length > 0) {
      if (addressBefore === undefined) {
        delete config[section];
      } else {
        config[section] = addressBefore;
      }
      return {
        ok: false,
        error: "operator_only",
        message: `Refusing update_config: ${ROUTER_MOVE_NEEDS_OPERATOR} (${changed.join(", ")}).`,
      };
    }
  }

  if (section === "hooks") {
    const mailRefusals = trustedRelayHooksMailConfigRefusals(
      { agents: config.agents, hooks: hooksBefore },
      { agents: config.agents, hooks: config.hooks },
    );
    if (mailRefusals.length > 0) {
      if (hooksBefore === undefined) {
        delete config.hooks;
      } else {
        config.hooks = hooksBefore;
      }
      return {
        ok: false,
        error: "invalid_param",
        message: `Refusing update_config: ${mailRefusals.join("; ")}`,
      };
    }
    const trustedHookPaths = changedOperatorOnlyOutsideRelayPaths(
      { agents: config.agents, hooks: hooksBefore },
      { agents: config.agents, hooks: config.hooks },
    );
    if (trustedHookPaths.length > 0) {
      if (hooksBefore === undefined) {
        delete config.hooks;
      } else {
        config.hooks = hooksBefore;
      }
      return {
        ok: false,
        error: "operator_only",
        message: `Refusing update_config: ${OUTSIDE_RELAY_AGENT_WRITE_REFUSAL} (${trustedHookPaths.join(", ")}).`,
      };
    }
  }

  return { ok: true, section, updated, unchanged, skipped };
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
  if (!config) {
    throw new Error(`config_not_found: ${configPath()}`);
  }
  const baseConfig = structuredClone(config);
  const result = applyAgentOp(config, agentId, updates);
  if (!result.ok) {
    throw new Error(`${result.error}: ${result.message}`);
  }
  const card = await prepareCardFields(config, agentId, result.card);
  if (!card.ok) {
    throw new Error(`${card.error}: ${card.message}`);
  }
  if (result.changed.length > 0) {
    await writeConfig(config, undefined, baseConfig);
    const refused = await applyCardFields(config, agentId, card.prepared);
    if (refused) {
      throw new Error(`invalid_avatar: ${refused}`);
    }
    notifyAgentsChanged({ action: "update_agent", agentId });
  }
  return { changed: result.changed, rejected: result.rejected };
}

/**
 * Apply an arbitrary mutation to 1p.json through the SANCTIONED write path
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
  | {
      ok: true;
      backup: string | null;
      backupScope: "1p.json" | null;
      diff: ConfigDiff;
      configDiff: ConfigDiff;
      agentDiff: ConfigDiff;
    }
  | ({ ok: false } & WriteFailurePayload)
  | { ok: false; error: string; message: string }
> {
  const config = await readConfig();
  if (!config) {
    return { ok: false, error: "config_not_found", message: `Could not read ${configPath()}` };
  }
  const baseConfig = structuredClone(config);
  try {
    mutate(config);
  } catch (e: any) {
    return { ok: false, error: "mutate_failed", message: e?.message ?? String(e) };
  }
  try {
    const cw = await writeConfig(config, opts, baseConfig);
    return { ok: true, ...cw };
  } catch (e: any) {
    return { ok: false, ...writeFailurePayload(e) };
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

function err(error: string, message?: string, details?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ ...details, error, message }) }],
  };
}

function writeErr(error: unknown) {
  const payload = writeFailurePayload(error);
  const { error: code, message, ...details } = payload;
  return err(code, message, details);
}

/** What the tool asks of the stores beyond the config file, for a change to the pretend projects. */
export type SiteAdminDeps = {
  /** Whether a project id is one this instance holds. */
  projectHeld: (projectId: string) => boolean;
  /** Whether this chat is filed in a project the config names as pretend. Throws when that cannot be told. */
  chatInPretendProject: (sessionKey: string) => boolean;
  /** The projects that may never be named pretend: the Default Project, and the one that holds the operator's own chat. */
  neverPretend: () => ReadonlySet<string>;
};

function projectHeldInStore(projectId: string): boolean {
  try {
    return getProject(projectId) !== null;
  } catch {
    return false;
  }
}

const SITE_ADMIN_STORES: SiteAdminDeps = {
  projectHeld: projectHeldInStore,
  chatInPretendProject: (sessionKey) => pretendProjectIdsOf(loadConfig()).has(getSessionProjectId(sessionKey)),
  neverPretend: () => new Set([DEFAULT_PROJECT_ID, getSessionProjectId(resolveMainSessionKeyFromConfig())]),
};

/** Caller context passed by the tool registrar for operator-confirm cards. */
export type SiteAdminCallerContext = {
  agentId?: string;
  operatorDeviceTurn?: OperatorDeviceTurn;
};

export function createSiteAdminTool(
  sessionKey?: string,
  runId?: string,
  deps: SiteAdminDeps = SITE_ADMIN_STORES,
  caller?: SiteAdminCallerContext,
) {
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
        confirmedDangerouslySkipValidation: params.confirmedDangerouslySkipValidation === true,
      };

      const config = await readConfig();
      if (!config) {
        return err("config_not_found", `Could not read ${configPath()}`);
      }
      const baseConfig = structuredClone(config);
      // Asked once a write is worked out and before it is made, by each of the three that write settings.
      const confirmProgramModels = () =>
        programModelConfirm(programModelConfigChanges(baseConfig, config), {
          confirm: toolCallConfirmOf("site_admin", params),
          sessionKey,
          runId,
        });

      switch (action) {
        case "list_agents": {
          const agents = config?.agents?.list;
          if (!Array.isArray(agents) || agents.length === 0) {
            return ok({ agents: [], message: "No agents configured." });
          }
          return ok({ agents: agents.map(summariseAgent) });
        }

        case "get_agent": {
          if (!agentId) {
            return err("missing_param", "agentId is required for get_agent");
          }
          const agent = findAgent(config, agentId);
          if (!agent) {
            return err("agent_not_found", `No agent with id '${agentId}'`);
          }
          return ok({ agent });
        }

        case "update_agent": {
          const relayKeys = updates && typeof updates === "object" ? outsideRelayTargetsUpdateKeys(updates) : [];
          if (relayKeys.length > 0) {
            if (!agentId) {
              return err("missing_param", "agentId is required for update_agent");
            }
            const agent = findAgent(config, agentId);
            if (!agent) {
              return err("agent_not_found", `No agent with id '${agentId}'`);
            }
            if (agentId === ENGRAM_AGENT_ID) {
              return err(
                "protected_system_agent",
                "Engram's system identity, workspace, prompt and tool configuration are fixed. Set its model through Model Routing.",
              );
            }
            if (relayKeys.some((key) => key !== "outsideRelayTargets")) {
              return err(
                "invalid_param",
                "Pass the whole outsideRelayTargets array (or null to clear) rather than dotted paths.",
              );
            }
            if (Object.keys(updates!).length > 1) {
              return err(
                "invalid_param",
                "outsideRelayTargets requires operator approval on a confirm card and must be its own update_agent call; update other fields separately.",
              );
            }
            const normalizedTargets = normalizeOutsideRelayTargetsValue(updates!.outsideRelayTargets);
            if (!normalizedTargets.ok) {
              return err("invalid_param", normalizedTargets.reason);
            }
            const currentTargets = readCanonicalOutsideRelayTargets(agent.outsideRelayTargets);
            const inheritedDefaults =
              readCanonicalOutsideRelayTargets(config?.agents?.defaults?.outsideRelayTargets) ?? [];
            if (sameOutsideRelayTargets(currentTargets, normalizedTargets.targets)) {
              return ok({
                agentId,
                changed: [],
                rejected: [],
                message: "No changes needed -- outsideRelayTargets already matches.",
              });
            }
            const trimmedSession = sessionKey?.trim() || undefined;
            const requesterId =
              caller?.agentId?.trim() || (trimmedSession ? parseAgentSessionKey(trimmedSession)?.agentId : undefined);
            if (!trimmedSession || !requesterId) {
              return err(
                "operator_only",
                "outsideRelayTargets can only be requested from an active operator chat so the operator can confirm on a card. Nothing was changed.",
              );
            }
            const reason = typeof params.reason === "string" ? params.reason.trim() : "";
            const asked = await askForAccess({
              requesterId,
              targetId: agentId,
              change: {
                kind: "outside-relay-targets",
                targets: normalizedTargets.targets,
                expectedPrevious: currentTargets,
                ...(normalizedTargets.targets === null && inheritedDefaults.length > 0 ? { inheritedDefaults } : {}),
              },
              reason,
              sessionKey: trimmedSession,
              operatorDeviceTurn: caller?.operatorDeviceTurn ?? {
                sessionKey: trimmedSession,
                agentId: requesterId,
                runId,
              },
            });
            if (!asked.ok) {
              return err("operator_only", asked.message, asked.denial ? { denial: asked.denial } : undefined);
            }
            return ok({
              status: "pending",
              agentId,
              outsideRelayTargets: normalizedTargets.targets,
              requestId: asked.requestId,
              question: asked.question,
              ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
              message: asked.message,
            });
          }

          const trustedHookKeys = updates && typeof updates === "object" ? trustedRelayHooksUpdateKeys(updates) : [];
          if (trustedHookKeys.length > 0) {
            if (!agentId) {
              return err("missing_param", "agentId is required for update_agent");
            }
            const agent = findAgent(config, agentId);
            if (!agent) {
              return err("agent_not_found", `No agent with id '${agentId}'`);
            }
            if (agentId === ENGRAM_AGENT_ID) {
              return err(
                "protected_system_agent",
                "Engram's system identity, workspace, prompt and tool configuration are fixed. Set its model through Model Routing.",
              );
            }
            if (trustedHookKeys.some((key) => key !== "trustedRelayHooks")) {
              return err(
                "invalid_param",
                "Pass the whole trustedRelayHooks array (or null to clear) rather than dotted paths.",
              );
            }
            if (Object.keys(updates!).length > 1) {
              return err(
                "invalid_param",
                "trustedRelayHooks requires operator approval on a confirm card and must be its own update_agent call; update other fields separately.",
              );
            }
            const normalizedHooks = normalizeTrustedRelayHooksValue(updates!.trustedRelayHooks);
            if (!normalizedHooks.ok) {
              return err("invalid_param", normalizedHooks.reason);
            }
            const mailPolicy = validateTrustedRelayHooksAgainstConfig(normalizedHooks.hooks, config);
            if (!mailPolicy.ok) {
              return err("invalid_param", mailPolicy.reason);
            }
            const currentHooks = readCanonicalTrustedRelayHooks(agent.trustedRelayHooks);
            if (sameTrustedRelayHooks(currentHooks, normalizedHooks.hooks)) {
              return ok({
                agentId,
                changed: [],
                rejected: [],
                message: "No changes needed -- trustedRelayHooks already matches.",
              });
            }
            const trimmedSession = sessionKey?.trim() || undefined;
            const requesterId =
              caller?.agentId?.trim() || (trimmedSession ? parseAgentSessionKey(trimmedSession)?.agentId : undefined);
            if (!trimmedSession || !requesterId) {
              return err(
                "operator_only",
                "trustedRelayHooks can only be requested from an active operator chat so the operator can confirm on a card. Nothing was changed.",
              );
            }
            const hookLabels = await resolveTrustedRelayHookLabels(config, normalizedHooks.hooks);
            const reason = typeof params.reason === "string" ? params.reason.trim() : "";
            const asked = await askForAccess({
              requesterId,
              targetId: agentId,
              change: {
                kind: "trusted-relay-hooks",
                hooks: normalizedHooks.hooks,
                expectedPrevious: currentHooks,
                ...(hookLabels ? { hookLabels } : {}),
              },
              reason,
              sessionKey: trimmedSession,
              operatorDeviceTurn: caller?.operatorDeviceTurn ?? {
                sessionKey: trimmedSession,
                agentId: requesterId,
                runId,
              },
            });
            if (!asked.ok) {
              return err("operator_only", asked.message, asked.denial ? { denial: asked.denial } : undefined);
            }
            return ok({
              status: "pending",
              agentId,
              trustedRelayHooks: normalizedHooks.hooks,
              requestId: asked.requestId,
              question: asked.question,
              ...(asked.alreadyAsked ? { alreadyAsked: true } : {}),
              message: asked.message,
            });
          }

          const unresolved = await unresolvedAddedSkills(config, agentId!, updates);
          if (unresolved.length > 0) {
            return err("unresolved_skills", unresolvedSkillsMessage(unresolved), { unresolved });
          }
          const result = applyAgentOp(config, agentId!, updates!);
          if (!result.ok) {
            return err(result.error, result.message);
          }
          const card = await prepareCardFields(config, agentId!, result.card);
          if (!card.ok) {
            return err(card.error, card.message);
          }

          if (result.changed.length === 0) {
            let noWrite: WriteConfigResult;
            try {
              noWrite = await writeConfig(config, writeOpts, baseConfig);
            } catch (error) {
              return writeErr(error);
            }
            const rejectedMessage =
              result.rejected.length > 0
                ? ` Rejected ${result.rejected.length} unknown key(s): ${result.rejected.join(", ")}.`
                : "";
            return ok({
              agentId,
              changed: [],
              rejected: result.rejected,
              ...noWrite,
              message: `No changes needed -- nothing was persisted.${rejectedMessage || " Values already match."}`,
            });
          }
          const verdict = confirmProgramModels();
          if (verdict && !verdict.ok) {
            return err(verdict.error, verdict.message);
          }
          let written: WriteConfigResult | null = null;
          if (result.changed.length > 0) {
            try {
              written = await writeConfig(config, writeOpts, baseConfig);
            } catch (e: any) {
              return writeErr(e);
            }
            verdict?.recordConfirmed();
            const refused = await applyCardFields(config, agentId!, card.prepared);
            if (refused) {
              return err("invalid_avatar", `The rest was written, but not the picture: ${refused}`);
            }
            notifyAgentsChanged({ action: "update_agent", agentId });
          }

          const parts = [`Updated ${result.changed.length} field(s).`];
          if (result.rejected.length > 0) {
            parts.push(`Rejected ${result.rejected.length} unknown key(s): ${result.rejected.join(", ")}.`);
          }
          if (written) {
            parts.push(summariseWriteResult(written) + ".");
          }
          // Identity/display fields apply live (notifyAgentsChanged pushed an
          // agents.updated). Only tell the agent a restart might be needed when a
          // field that genuinely needs one (tools, skills, model, ...) changed --
          // otherwise it wrongly advises the user to refresh after a rename.
          const allLive = result.changed.length > 0 && result.changed.every((f) => LIVE_AGENT_FIELDS.has(f));
          if (allLive) {
            parts.push(
              "Applied live: the new name/look updates in any open window within a moment, no refresh or restart needed.",
            );
          } else if (result.changed.length > 0) {
            parts.push("Gateway restart may be needed for some changes to take effect.");
          }
          return ok({
            agentId,
            changed: result.changed,
            rejected: result.rejected,
            diff: written?.diff,
            configDiff: written?.configDiff,
            agentDiff: written?.agentDiff,
            backup: written?.backup,
            backupScope: written?.backupScope,
            message: parts.join(" "),
          });
        }

        case "get_config": {
          if (!section) {
            return err("missing_param", "section is required for get_config");
          }
          const value = config[section];
          if (value === undefined) {
            return ok({ section, exists: false, message: `No '${section}' key in config.` });
          }
          return ok({ section, value });
        }

        case "update_config": {
          // The pretend projects are the operator's: a change goes ahead only after the confirm step, and the write
          // below is then the ordinary one (`arc-live/pretend-confirm.ts`).
          let arcConfirmed = false;
          if (section === "arc") {
            const trial = structuredClone(config);
            const probe = applyConfigOp(trial, section, updates ?? {}, params.replace === true, { arcConfirmed: true });
            if (!probe.ok) {
              return err(probe.error, probe.message);
            }
            // A value that is no list of project ids is refused before a token is made for it.
            const shape = ArcSchema.safeParse(trial.arc);
            if (!shape.success) {
              return err("invalid_param", `arc: ${shape.error.issues[0]?.message ?? "not a list of project ids"}`);
            }
            // A project id no project holds (a typo, a name, another case) would read as success and fence nothing.
            const notHeld = newPretendIdsNotHeld(config, trial, deps.projectHeld);
            if (notHeld.length > 0) {
              return err("invalid_param", `arc: ${notHeld.join(", ")} is not the id of a project on this instance.`);
            }
            // A token is bound to a chat and a run: with either missing it could be used in another run.
            if (!sessionKey || !runId) {
              return err("operator_only", `Refusing update_config: ${ARC_AGENT_WRITE_REFUSAL}.`);
            }
            // A chat of a pretend project is a test, and a test cannot take its own fence off or put a real project
            // under one; and no chat may name the Default Project or the project of the operator's own chat. Decided
            // here, from the stores, never from what the call says; a store that cannot be read refuses.
            try {
              if (deps.chatInPretendProject(sessionKey)) {
                return err(
                  "operator_only",
                  "Refusing update_config: a chat filed in a pretend project cannot change which projects are pretend.",
                );
              }
              const never = deps.neverPretend();
              const named = newPretendIds(config, trial).filter((id) => never.has(id));
              if (named.length > 0) {
                return err(
                  "invalid_param",
                  `arc: ${named.join(", ")} cannot be a pretend project (it is the Default Project or the project that holds the operator's own chat).`,
                );
              }
            } catch {
              return err("operator_only", "Refusing update_config: the projects could not be checked.");
            }
            const refused = arcChangeRefusal({
              before: config,
              after: trial,
              call: toolCallConfirmOf("site_admin", params),
              sessionKey,
              runId,
            });
            if (refused) {
              return err(refused.error, refused.message);
            }
            arcConfirmed = true;
          }
          const result = applyConfigOp(config, section!, updates!, params.replace === true, { arcConfirmed });
          if (!result.ok) {
            return err(result.error, result.message);
          }

          if (result.updated.length === 0) {
            let noWrite: WriteConfigResult;
            try {
              noWrite = await writeConfig(config, writeOpts, baseConfig);
            } catch (error) {
              return writeErr(error);
            }
            const skippedNote = result.skipped.length
              ? ` Ignored ${result.skipped.length} null/absent value(s) (${result.skipped.join(", ")}); update_config cannot delete keys.`
              : "";
            return ok({
              section,
              updated: [],
              unchanged: result.unchanged,
              skipped: result.skipped,
              ...noWrite,
              message: `No changes needed -- '${section}' already matches the requested values.${skippedNote}`,
            });
          }
          const verdict = confirmProgramModels();
          if (verdict && !verdict.ok) {
            return err(verdict.error, verdict.message);
          }
          let cw: WriteConfigResult;
          try {
            cw = await writeConfig(config, writeOpts, baseConfig);
          } catch (e: any) {
            return writeErr(e);
          }
          verdict?.recordConfirmed();
          const skippedNote = result.skipped.length
            ? ` IGNORED ${result.skipped.length} null/absent value(s) (${result.skipped.join(", ")}) -- update_config cannot delete keys.`
            : "";
          return ok({
            section,
            updated: result.updated,
            unchanged: result.unchanged,
            skipped: result.skipped,
            diff: cw.diff,
            configDiff: cw.configDiff,
            agentDiff: cw.agentDiff,
            backup: cw.backup,
            backupScope: cw.backupScope,
            message: `Updated '${section}' config section. ${summariseWriteResult(cw)}.${skippedNote} Gateway restart may be needed for changes to take effect.`,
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
            if (op.action !== "update_agent") {
              continue;
            }
            const toolPolicyKeys = agentToolPolicyUpdateKeys(op.updates ?? {});
            if (toolPolicyKeys.length > 0) {
              const rejection = toolPolicyAuthorityError(toolPolicyKeys);
              return err(rejection.error, `ops[${i}]: ${rejection.message}`);
            }
            const relayKeys = outsideRelayTargetsUpdateKeys(op.updates ?? {});
            if (relayKeys.length > 0) {
              return err(
                "operator_only",
                `ops[${i}]: outsideRelayTargets requires operator approval on a confirm card; call site_admin update_agent directly with outsideRelayTargets alone, not inside a batch.`,
              );
            }
            const trustedHookKeys = trustedRelayHooksUpdateKeys(op.updates ?? {});
            if (trustedHookKeys.length > 0) {
              if (op.updates && Object.hasOwn(op.updates, "trustedRelayHooks")) {
                const normalizedHooks = normalizeTrustedRelayHooksValue(op.updates.trustedRelayHooks);
                if (!normalizedHooks.ok) {
                  return err("invalid_param", `ops[${i}]: ${normalizedHooks.reason}`);
                }
                const mailPolicy = validateTrustedRelayHooksAgainstConfig(normalizedHooks.hooks, config);
                if (!mailPolicy.ok) {
                  return err("invalid_param", `ops[${i}]: ${mailPolicy.reason}`);
                }
              }
              return err(
                "operator_only",
                `ops[${i}]: trustedRelayHooks requires operator approval on a confirm card; call site_admin update_agent directly with trustedRelayHooks alone, not inside a batch.`,
              );
            }
            const unresolved = await unresolvedAddedSkills(config, op.agentId, op.updates);
            if (unresolved.length > 0) {
              return err("unresolved_skills", `ops[${i}]: ${unresolvedSkillsMessage(unresolved)}`, { unresolved });
            }
          }

          const batchBefore = structuredClone(config);
          // Apply all operations to the in-memory config before writing
          const results: Array<Record<string, any>> = [];
          // Names, emoji and pictures go on the agents' cards, after the write
          // (`applyCardFields`): the last of each asked for each agent, as the
          // ops apply in order.
          const cardFields = new Map<string, AgentCardFields>();
          for (let i = 0; i < ops.length; i++) {
            const op = ops[i];
            if (op.action === "update_agent") {
              const result = applyAgentOp(config, op.agentId, op.updates);
              if (!result.ok) {
                return err(result.error, `ops[${i}]: ${result.message}`);
              }
              results.push({
                action: "update_agent",
                agentId: op.agentId,
                changed: result.changed,
                rejected: result.rejected,
              });
              if (result.card) {
                cardFields.set(op.agentId, { ...cardFields.get(op.agentId), ...result.card });
              }
            } else if (op.action === "update_config") {
              const result = applyConfigOp(config, op.section, op.updates, op.replace === true);
              if (!result.ok) {
                return err(result.error, `ops[${i}]: ${result.message}`);
              }
              results.push({
                action: "update_config",
                section: op.section,
                updated: result.updated,
                unchanged: result.unchanged,
                skipped: result.skipped,
              });
            } else {
              return err(
                "invalid_op",
                `ops[${i}]: action must be "update_agent" or "update_config", got "${(op as any).action}"`,
              );
            }
          }

          const batchIntended = diffPersistedConfig({
            beforeRoot: stripAgentsListForDisk(batchBefore),
            beforeComposed: batchBefore,
            afterRoot: stripAgentsListForDisk(config),
            afterComposed: config,
          });
          const batchRootDiff = diffConfig(
            withoutGeneratedConfigMeta(stripAgentsListForDisk(batchBefore)),
            withoutGeneratedConfigMeta(stripAgentsListForDisk(config)),
          );
          // A rename (or emoji) that ends where the card already is (A, then
          // back) is none; a picture always counts.
          const cardsToApply: Array<[string, PreparedAgentCardFields]> = [];
          for (const [cardAgentId, fields] of cardFields) {
            const moving = agentCardFieldsChanged(cardAgentId, fields);
            if (moving.length === 0) {
              continue;
            }
            const prepared = await prepareCardFields(config, cardAgentId, {
              ...(moving.includes("name") ? { name: fields.name } : {}),
              ...(moving.includes("identity.emoji") ? { emoji: fields.emoji } : {}),
              ...(moving.includes("identity.avatar") ? { avatar: fields.avatar } : {}),
            });
            if (!prepared.ok) {
              return err(prepared.error, `${cardAgentId}: ${prepared.message}`);
            }
            cardsToApply.push([cardAgentId, prepared.prepared ?? {}]);
          }
          const netChange =
            batchRootDiff.changeCount > 0 || batchIntended.agentDiff.changeCount > 0 || cardsToApply.length > 0;
          const changedAgent = results.some((result) => result.action === "update_agent" && result.changed.length > 0);
          if (!netChange) {
            let noWrite: WriteConfigResult;
            try {
              noWrite = await writeConfig(config, writeOpts, baseConfig);
            } catch (error) {
              return writeErr(error);
            }
            const cancelled = results.some((result) =>
              result.action === "update_agent" ? result.changed.length > 0 : result.updated.length > 0,
            );
            const rejectedCount = results.reduce((total, result) => total + (result.rejected?.length ?? 0), 0);
            const noWriteResults = results.map((result) => ({
              ...result,
              persisted: false,
            }));
            const reason = cancelled
              ? "The operations cancelled out to the original state; nothing was written."
              : "All requested values already matched; nothing was written.";
            const rejectedNote =
              rejectedCount > 0 ? ` ${rejectedCount} unknown field(s) were rejected; see results.` : "";
            return ok({
              operations: results.length,
              results: noWriteResults,
              ...noWrite,
              message: `No changes needed -- ${reason}${rejectedNote}`,
            });
          }

          const verdict = confirmProgramModels();
          if (verdict && !verdict.ok) {
            return err(verdict.error, verdict.message);
          }
          // Single validated write for every operation that changed state.
          let bw: WriteConfigResult;
          try {
            bw = await writeConfig(config, writeOpts, baseConfig);
          } catch (e: any) {
            return writeErr(e);
          }
          verdict?.recordConfirmed();
          const pictureRefusals: string[] = [];
          for (const [cardAgentId, prepared] of cardsToApply) {
            const refused = await applyCardFields(config, cardAgentId, prepared);
            if (refused) {
              pictureRefusals.push(`${cardAgentId}: ${refused}`);
            }
          }
          if (changedAgent) {
            notifyAgentsChanged({ action: "batch" });
          }

          return ok({
            operations: results.length,
            results: results.map((result) => ({
              ...result,
              persisted: result.action === "update_agent" ? result.changed.length > 0 : result.updated.length > 0,
            })),
            diff: bw.diff,
            configDiff: bw.configDiff,
            agentDiff: bw.agentDiff,
            backup: bw.backup,
            backupScope: bw.backupScope,
            ...(pictureRefusals.length > 0 ? { pictureRefusals } : {}),
            message: `Applied ${results.length} operation(s) in a single write. ${summariseWriteResult(bw)}. Gateway restart may be needed for some changes to take effect.${pictureRefusals.length > 0 ? ` Pictures not set: ${pictureRefusals.join("; ")}.` : ""}`,
          });
        }

        case "restart": {
          // Ask the runtime's own restart scheduler for an in-process restart --
          // the plugin runs INSIDE the runtime process. The run loop's SIGUSR1
          // handler re-runs runtime start(): it re-reads 1p.json from disk
          // (rebuilding a stale runtime config snapshot, so agents added since
          // boot reappear) and recreates the server, plugins and channels. Same
          // path config.patch and the core `runtime` tool use; works identically
          // on k8s and bare-metal, no process-exit/supervisor dependency.
          // Requires commands.restart !== false (the default).
          //
          // Why the scheduler and not a raw process.kill(SIGUSR1) (#540): the run
          // loop treats a raw signal as an external request and defers it behind
          // in-flight runs for up to five minutes WITHOUT logging, and a request
          // that arrives while a deferral is already waiting must join it rather
          // than queue a second restart behind it. The scheduler's result says
          // which of those happened, so the message below can tell the truth:
          // "triggered now" was what this tool said while nothing happened.
          //
          // The OLD path stamped env.vars.PLAYER_ONE_RESTART_AT and relied on the
          // config-file watcher to notice and restart -- but that watcher never
          // fires on k8s volumes (atomic writes to /data/state deliver no fs
          // events), so the button returned instantly and did nothing. See
          // engram: how-the-gateway-restarts-and-config-propagates.
          const reason =
            typeof params.reason === "string" && params.reason.trim()
              ? `site_admin: ${params.reason.trim().slice(0, 160)}`
              : "site_admin";
          let scheduled: import("../../infra/restart.js").ScheduledRestart;
          try {
            const { scheduleGatewaySigusr1Restart } = await import("../../infra/restart.js");
            scheduled = scheduleGatewaySigusr1Restart({ delayMs: 0, reason });
          } catch (e: any) {
            return err("restart_failed", e?.message ?? String(e));
          }
          const seconds = Math.max(1, Math.ceil(scheduled.delayMs / 1000));
          const message = scheduled.deferred
            ? scheduled.coalesced
              ? `A gateway restart is already waiting for ${scheduled.deferredPendingCount ?? "in-flight"} in-flight operation(s) to finish; this request joined it. It restarts when they finish, or after at most ${seconds}s more. Do not send another restart: it would join the same one.`
              : `Gateway restart queued: ${scheduled.deferredPendingCount ?? "in-flight"} operation(s) are in flight, so it restarts when they finish, or after at most ${seconds}s. Until it lands, restart-required config changes (plugins, acp, gateway) are on disk but not live. Do not send another restart: it would join this one.`
            : scheduled.coalesced
              ? `A gateway restart is already scheduled (in about ${seconds}s); this request joined it.`
              : scheduled.delayMs > 0
                ? `Gateway restart scheduled in about ${seconds}s (cooldown after the previous restart). In-process restart: re-reads config, reloads plugins and agents; expect a brief WebSocket drop.`
                : "Gateway restart triggered now (SIGUSR1 in-process restart: re-reads config, reloads plugins and agents). Expect a brief WebSocket drop.";
          return ok({
            restarting: true,
            scheduled,
            message,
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
            const targetVersion = updateGateCurrentVersion() ?? getPlayerOneBuildInfo().version;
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
          const currentVersion = getPlayerOneBuildInfo().version;
          const reason =
            typeof params.reason === "string" && params.reason.length > 0 ? params.reason : "walkthrough-complete";
          const outcome: UpdateCompletionOutcome =
            params.outcome === "partial" || params.outcome === "operator-deferred" ? params.outcome : "complete";
          try {
            const result = await clearUpdateGate({
              mainWorkspace: mainWs,
              currentVersion,
              clearedReason: reason,
              outcome,
            });
            console.info(`[site_admin] update gate released outcome=${outcome} lastVersion=${result.lastVersion}`);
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
          return err("unknown_action", `Unknown action '${textFromUnknown(action)}'`);
      }
    },
  };
}
