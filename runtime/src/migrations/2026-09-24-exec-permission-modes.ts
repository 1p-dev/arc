/**
 * Stamp each instance's permission mode from what it effectively does today,
 * once, at the first boot of the release that brings the modes
 * (planning/exec-approvals/agent-permission-modes.md, section 6, decided
 * 2026-09-24).
 *
 * WHY. Until this release a command that names no host skips the exec gate,
 * and the modes put every command through it. Turning that on without a
 * stamp is the card storm of 0f705010f (reverted the same week): every
 * `head` on every instance would have raised a card. So before any command
 * runs, the instance reads its own state and writes the matching mode as its
 * site default, and as an agent's own mode where that agent behaves
 * differently. Nothing is switched into asking.
 *
 * THE MAPPING (the plan's table, and decision 3):
 *
 * - no exec host set and no sandbox runtime: the implicit path, which skips
 *   the gate. Everything. Mixed instances, whose agents sometimes name the
 *   gateway host and meet the gate, take the side that asks less: Everything.
 * - an explicit gateway host: the gate as the gate reads it. Security full or
 *   ask off is Everything; the allowlist asking on a miss is Conservative,
 *   with its allow entries kept; ask always is Conservative; security deny
 *   (nothing runs) is Conservative, the strictest mode there is.
 * - a sandboxed agent, or one whose commands go to the paired computer: no
 *   mode of its own. Its jail, or Easy Rider's access level, governs it.
 * - a new instance, never used and never configured for exec: Most things.
 *
 * WHERE IT WRITES. `exec-approvals.json` only (section 7): `defaults.mode` and
 * `agents.<id>.mode`, through the approvals store. The operator's config is
 * read, never written; its `tools.exec` keys stay as they are, which is what
 * a rollback reads.
 *
 * ONCE. The runner's marker is written in the same step, and `verify` reads
 * the data: a file that already carries a site default is adopted untouched,
 * so an interrupted boot that wrote the file but not the marker is not
 * re-decided. An install where the file has no directory to go to yet waits
 * (`deferral`) rather than create one.
 */

import fs from "node:fs";
import path from "node:path";
import { listAgentEntries, listAgentIds, resolveAgentConfig } from "../agents/agent-scope.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import {
  isPermissionMode,
  NEW_INSTANCE_PERMISSION_MODE,
  PERMISSION_MODE_LABELS,
  type PermissionMode,
} from "../canon/exec-permission-modes.js";
import { resolveEasyAgentsDir } from "../canon/paths.js";
import { loadConfig as loadRuntimeConfig, type EasyConfig } from "../config/config.js";
import {
  type ExecApprovalsFile,
  type ExecAsk,
  type ExecSecurity,
  maxAsk,
  minSecurity,
  normalizeExecAsk,
  normalizeExecHost,
  normalizeExecSecurity,
  readExecApprovalsSnapshot,
  resolveExecApprovalsFromFile,
  resolveExecApprovalsPath,
  saveExecApprovals,
} from "../infra/exec-approvals.js";
import { DEFAULT_AGENT_ID } from "../routing/session-key.js";
import type { EasyMigration } from "./types.js";

export const EXEC_PERMISSION_MODES_MIGRATION_ID = "2026-09-24-exec-permission-modes";

export type ExecPermissionStampInput = {
  config: EasyConfig;
  /** The approvals file as the store reads it (normalised). */
  approvals: ExecApprovalsFile;
  /** Whether any agent has a session transcript: the instance has been used. */
  used: boolean;
};

export type ExecPermissionStamp = {
  /** Written to `defaults.mode`. */
  site: PermissionMode;
  /** Why, in a few words, for the boot log. */
  siteBecause: string;
  /** `agents.<id>.mode`, only for agents that behave differently from the site default. */
  agents: Record<string, PermissionMode>;
};

type Effective = { mode: PermissionMode | null; because: string };

type ExecSettings = { host?: unknown; security?: unknown; ask?: unknown } | undefined;

function hasOwnGateSettings(exec: ExecSettings): boolean {
  return Boolean(exec && (exec.host !== undefined || exec.security !== undefined || exec.ask !== undefined));
}

/**
 * Whether anything about exec was set: in the config (the instance or an
 * agent) or in the approvals file (a gate setting, or any allow entry). A new
 * instance that was provisioned with one keeps what it says, since stamping
 * Most things over an explicit "never ask" would switch it into asking.
 */
function execWasConfigured(config: EasyConfig, approvals: ExecApprovalsFile): boolean {
  if (hasOwnGateSettings(config.tools?.exec)) {
    return true;
  }
  if (listAgentEntries(config).some((entry) => hasOwnGateSettings(entry.tools?.exec))) {
    return true;
  }
  if (approvals.defaults?.security !== undefined || approvals.defaults?.ask !== undefined) {
    return true;
  }
  return Object.values(approvals.agents ?? {}).some(
    (entry) =>
      entry.security !== undefined || entry.ask !== undefined || (entry.allowlist?.length ?? 0) > 0,
  );
}

/**
 * The gate as the gateway host applies it today, for one agent or (with no
 * agent) for an agent with no settings of its own: the config's security
 * (allowlist when unset) and ask (the approvals file's default, else on-miss)
 * meet the approvals file's own, the lower security and the higher ask
 * winning, except that ask off in the approvals file silences the ask
 * (`bash-tools.exec.ts` and `resolveExecHostApprovalContext`). Read here
 * rather than called, because the gate's resolver reads and writes the live
 * file.
 */
function gateMode(exec: ExecSettings, approvals: ExecApprovalsFile, agentId: string | undefined): Effective {
  const configSecurity: ExecSecurity = normalizeExecSecurity(exec?.security as string | undefined) ?? "allowlist";
  const configAsk: ExecAsk =
    normalizeExecAsk(exec?.ask as string | undefined) ?? normalizeExecAsk(approvals.defaults?.ask) ?? "on-miss";
  // The site default is what an agent without an entry of its own sees: the
  // wildcard, then the defaults.
  const file: ExecApprovalsFile = agentId
    ? approvals
    : { ...approvals, agents: approvals.agents?.["*"] ? { "*": approvals.agents["*"] } : {} };
  const resolved = resolveExecApprovalsFromFile({
    file,
    agentId: agentId ?? DEFAULT_AGENT_ID,
    overrides: { security: configSecurity, ask: configAsk },
  });
  const security = minSecurity(configSecurity, resolved.agent.security);
  const ask = resolved.agent.ask === "off" ? "off" : maxAsk(configAsk, resolved.agent.ask);

  if (security === "deny") {
    return { mode: "conservative", because: "the gateway host refuses every command (security deny)" };
  }
  if (ask === "always") {
    return { mode: "conservative", because: "the gateway host asks before every command (ask always)" };
  }
  if (security === "full") {
    return { mode: "everything", because: "the gateway host runs anything (security full)" };
  }
  if (ask === "off") {
    return { mode: "everything", because: "the gateway host never asks (ask off)" };
  }
  return { mode: "conservative", because: "the gateway host asks on an allowlist miss" };
}

/** What one agent (or, with none, the site) effectively does today. */
function effectiveMode(config: EasyConfig, approvals: ExecApprovalsFile, agentId: string | undefined): Effective {
  const siteExec = config.tools?.exec;
  const exec: ExecSettings = agentId
    ? { ...siteExec, ...pickDefined(resolveAgentConfig(config, agentId)?.tools?.exec) }
    : siteExec;
  const host = normalizeExecHost(exec?.host as string | undefined);

  if (host === null) {
    if (agentId && resolveSandboxConfigForAgent(config, agentId).mode === "all") {
      return { mode: null, because: "sandboxed" };
    }
    return { mode: "everything", because: "no exec host is set, so commands take the implicit path past the gate" };
  }
  if (host === "gateway") {
    return gateMode(exec, approvals, agentId);
  }
  // An explicit sandbox or node host. For an agent the mode never applies:
  // its jail, or the paired computer's own access level, is the control. For
  // the site default, the gate is what a command that does reach the gateway
  // (an elevated one) meets today.
  if (agentId) {
    return { mode: null, because: host === "node" ? "runs on the paired computer" : "sandboxed" };
  }
  return gateMode(exec, approvals, undefined);
}

function pickDefined(exec: ExecSettings): Record<string, unknown> {
  if (!exec) {
    return {};
  }
  return Object.fromEntries(
    (["host", "security", "ask"] as const)
      .filter((key) => exec[key] !== undefined)
      .map((key) => [key, exec[key]]),
  );
}

/** The stamp for this instance, from its config, its approvals file and whether it has been used. */
export function decideExecPermissionStamp(input: ExecPermissionStampInput): ExecPermissionStamp {
  const { config, approvals, used } = input;
  if (!used && !execWasConfigured(config, approvals)) {
    return {
      site: NEW_INSTANCE_PERMISSION_MODE,
      siteBecause: "a new instance, with no session yet and nothing set for exec",
      agents: {},
    };
  }

  const site = effectiveMode(config, approvals, undefined);
  // The site is never "does not apply": only an agent can be sandboxed or
  // sent to the paired computer.
  const siteMode = site.mode ?? "everything";
  const agentIds = new Set([
    ...listAgentIds(config),
    ...Object.keys(approvals.agents ?? {}).filter((id) => id !== "*"),
  ]);
  const agents: Record<string, PermissionMode> = {};
  for (const agentId of [...agentIds].toSorted()) {
    const own = effectiveMode(config, approvals, agentId);
    if (own.mode !== null && own.mode !== siteMode) {
      agents[agentId] = own.mode;
    }
  }
  return { site: siteMode, siteBecause: site.because, agents };
}

/** The approvals file with the stamp written in, everything else as it was. */
export function applyExecPermissionStamp(file: ExecApprovalsFile, stamp: ExecPermissionStamp): ExecApprovalsFile {
  const agents = { ...file.agents };
  for (const [agentId, mode] of Object.entries(stamp.agents)) {
    agents[agentId] = { ...agents[agentId], mode };
  }
  return { ...file, defaults: { ...file.defaults, mode: stamp.site }, agents };
}

/**
 * Whether any agent has a session transcript (`<stateDir>/agents/<id>/sessions/*.jsonl`),
 * the one sign of use that every release, 0.3.171 included, has kept in the
 * same place. It stops at the first one. A directory that cannot be read for
 * any reason other than being absent counts as used, so a doubt keeps an
 * instance's behaviour rather than switching it into asking.
 */
export function instanceHasSessionTranscripts(agentsDir: string = resolveEasyAgentsDir()): boolean {
  let agentDirs: fs.Dirent[];
  try {
    agentDirs = fs.readdirSync(agentsDir, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  for (const agentDir of agentDirs) {
    if (!agentDir.isDirectory() && !agentDir.isSymbolicLink()) {
      continue;
    }
    let sessions: fs.Dir | undefined;
    try {
      sessions = fs.opendirSync(path.join(agentsDir, agentDir.name, "sessions"));
      for (let entry = sessions.readSync(); entry; entry = sessions.readSync()) {
        if (entry.isFile() && entry.name.includes(".jsonl")) {
          return true;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") {
        return true;
      }
    } finally {
      sessions?.closeSync();
    }
  }
  return false;
}

function describeStamp(stamp: ExecPermissionStamp): string {
  const agents = Object.entries(stamp.agents).map(([agentId, mode]) => `${agentId} ${PERMISSION_MODE_LABELS[mode]}`);
  return [
    `permission modes stamped: site default ${PERMISSION_MODE_LABELS[stamp.site]} (${stamp.siteBecause})`,
    agents.length > 0 ? `; agents with their own: ${agents.join(", ")}` : "",
  ].join("");
}

/** True when the approvals file, as the store reads it, already carries a site default. */
function siteDefaultStamped(): boolean {
  return isPermissionMode(readExecApprovalsSnapshot().file.defaults?.mode);
}

export function createExecPermissionModesMigration(
  deps: {
    loadConfig?: () => EasyConfig;
    used?: () => boolean;
  } = {},
): EasyMigration {
  const loadConfig = deps.loadConfig ?? loadRuntimeConfig;
  const used = deps.used ?? (() => instanceHasSessionTranscripts());
  return {
    id: EXEC_PERMISSION_MODES_MIGRATION_ID,
    introducedIn: "0.3.258",
    kind: "boot-once",
    run: ({ log }) => {
      const snapshot = readExecApprovalsSnapshot();
      // A file that is there but cannot be read is left exactly as it is: the
      // store would read it as empty, and writing that back would lose
      // whatever the operator can still recover from it by hand. The throw
      // rolls back, and the next boot tries again.
      if (snapshot.exists) {
        let readable = false;
        try {
          readable = (JSON.parse(snapshot.raw ?? "") as { version?: unknown })?.version === 1;
        } catch {
          readable = false;
        }
        if (!readable) {
          throw new Error(`${snapshot.path} cannot be read, so no permission mode was stamped; it is left as it is`);
        }
      }
      if (isPermissionMode(snapshot.file.defaults?.mode)) {
        return;
      }
      const stamp = decideExecPermissionStamp({ config: loadConfig(), approvals: snapshot.file, used: used() });
      saveExecApprovals(applyExecPermissionStamp(snapshot.file, stamp));
      log.info(describeStamp(stamp));
    },
    verify: () => siteDefaultStamped(),
    // The approvals store names `~/.openclaw` whatever the install is called.
    // On every running instance that directory exists (it is the config
    // home), but a fresh install that has only ever had `~/.easy` must never
    // grow the old-named tree, and creating it here would. So such an install
    // waits, unmarked, and is stamped on the first boot where the file has a
    // home to go to.
    deferral: () => {
      const filePath = resolveExecApprovalsPath();
      return fs.existsSync(filePath) || fs.existsSync(path.dirname(filePath))
        ? undefined
        : `${path.dirname(filePath)} does not exist, and stamping would create it`;
    },
  };
}

export const migration: EasyMigration = createExecPermissionModesMigration();
