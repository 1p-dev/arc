import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect, isDeepStrictEqual } from "node:util";
import JSON5 from "json5";
import { ensureOwnerDisplaySecret } from "../agents/owner-display.js";
import { applyProvidersOverlay } from "../agents/providers/overlay.js";
import { findIntroducedSandboxProblems } from "../agents/sandbox/config-problems.js";
import { isKnownCoreToolId } from "../agents/tool-catalog.js";
import { expandToolGroups, normalizeToolList } from "../agents/tool-policy-shared.js";
import { isSamePath } from "../canon/paths.js";
import { loadDotEnv } from "../infra/dotenv.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";
import { replaceByRename } from "../infra/replace-by-rename.js";
import {
  loadShellEnvFallback,
  resolveShellEnvFallbackTimeoutMs,
  shouldDeferShellEnvFallback,
  shouldEnableShellEnvFallback,
} from "../infra/shell-env.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { sanitizeTerminalText } from "../terminal/safe-text.js";
import { parseJsonWithJson5Fallback } from "../utils/parse-json-compat.js";
import { VERSION } from "../version.js";
import { DuplicateAgentDirError, findDuplicateAgentDirs } from "./agent-dirs.js";
import { createAgentsListStandingBackupArtifact } from "./agent-files-backup.js";
import {
  type AgentEntry,
  type AgentFileMutationRecord,
  agentsDirFingerprint,
  canonicalAgentEntryIds,
  composeAgentsListFromFiles,
  listAgentEntryFiles,
  readAgentFilesSourceState,
  stageAgentEntryFileChanges,
  stripAgentsListForDisk,
} from "./agent-files.js";
import {
  cleanOrphanBackups,
  hardenBackupPermissions,
  retainDatedConfigBackup,
  rotateConfigBackups,
} from "./backup-rotation.js";
import { sanitizeConfigForBoot } from "./boot-sanitize.js";
import {
  configSourceCacheKey,
  hasConfigCommittedListeners,
  noteConfigCacheCleared,
  noteConfigSourcesChanged,
  notifyConfigCommitted,
} from "./config-source-key.js";
import {
  applyCompactionDefaults,
  applySentryDefaults,
  applyAgentDefaults,
  applyLoggingDefaults,
  applyMessageDefaults,
  applyModelDefaults,
  applySessionDefaults,
  applyTalkConfigNormalization,
  findIntroducedModelAliasClashes,
} from "./defaults.js";
import { restoreEnvVarRefs } from "./env-preserve.js";
import { type EnvSubstitutionWarning, containsEnvVarReference, resolveConfigEnvVars } from "./env-substitution.js";
import { applyConfigEnvVars } from "./env-vars.js";
import { ConfigIncludeError, readConfigIncludeFileWithGuards, resolveConfigIncludes } from "./includes.js";
import {
  clearConfigRecoveryAttempted,
  ConfigRecoveryConflictError,
  isConfigRecoveryEnabled,
  recoverConfigFromBackupRing,
} from "./io-recovery.js";
import { pendingLegacyConfigMigration } from "./legacy-migrate.js";
import { aimPatchAtLegacyKeys } from "./legacy-patch-target.js";
import { applyLegacyMigrations, findLegacyConfigIssues } from "./legacy.js";
import { applyMergePatch } from "./merge-patch.js";
import { normalizeExecSafeBinProfilesInConfig } from "./normalize-exec-safe-bin.js";
import { normalizeConfigPaths } from "./normalize-paths.js";
import { resolveConfigPath, resolveDefaultConfigCandidates, resolveStateDir } from "./paths.js";
import { isBlockedObjectKey } from "./prototype-keys.js";
import { applyConfigOverrides } from "./runtime-overrides.js";
import { RedactedSecretRefWriteError, restoreRedactedSecretRefs } from "./secret-ref-guard.js";
import type { PlayerOneConfig, ConfigFileSnapshot, ConfigValidationIssue, LegacyConfigIssue } from "./types.js";
import { validateConfigObjectRawWithPlugins, validateConfigObjectWithPlugins } from "./validation.js";
import { shouldWarnOnTouchedVersion } from "./version.js";
import {
  assertConfigWriteLeaseForPath,
  assertConfigSourceUnchanged,
  canonicalizeConfigPathSync,
  configSourceIdentitiesEqual,
  ConfigWriteConflictError,
  deferUntilConfigWriteLeaseReleased,
  hashConfigSourceRaw,
  nextConfigRevision,
  registerConfigSourceLineage,
  resolveConfigWriteBaseline,
  withConfigWriteLease,
  type ConfigSourceFileIdentity,
  type ConfigSourceIdentity,
  type ConfigWriteLease,
} from "./write-transaction.js";

// Re-export for backwards compatibility
export { CircularIncludeError, ConfigIncludeError } from "./includes.js";
export { MissingEnvVarError } from "./env-substitution.js";
export { ConfigWriteConflictError, isConfigWriteConflictError, withConfigWriteLease } from "./write-transaction.js";
export type { ConfigSourceIdentity, ConfigWriteLease } from "./write-transaction.js";

// The provider keys here are imported from the login shell only so the
// Accounts page can offer them for one-click import: a provider key in the
// environment is never used to call a provider (plan one-provider-connection,
// phase 7). ELEVENLABS_API_KEY left with the voice key store (phase 6).
const SHELL_ENV_EXPECTED_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "ZAI_API_KEY",
  "OPENROUTER_API_KEY",
  "AI_GATEWAY_API_KEY",
  "MINIMAX_API_KEY",
  "MODELSTUDIO_API_KEY",
  "SYNTHETIC_API_KEY",
  "KILOCODE_API_KEY",
  "TELEGRAM_BOT_TOKEN",
  "DISCORD_BOT_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "PLAYER_ONE_GATEWAY_TOKEN",
  "PLAYER_ONE_GATEWAY_PASSWORD",
];

const OPEN_DM_POLICY_ALLOW_FROM_RE =
  /^(?<policyPath>[a-z0-9_.-]+)\s*=\s*"open"\s+requires\s+(?<allowPath>[a-z0-9_.-]+)(?:\s+\(or\s+[a-z0-9_.-]+\))?\s+to include "\*"$/i;

const CONFIG_AUDIT_LOG_FILENAME = "config-audit.jsonl";
const loggedInvalidConfigs = new Set<string>();

type ConfigWriteAuditResult = "rename" | "copy-fallback" | "unchanged" | "failed";

type ConfigWriteAuditRecord = {
  ts: string;
  source: "config-io";
  event: "config.write";
  result: ConfigWriteAuditResult;
  configPath: string;
  pid: number;
  ppid: number;
  cwd: string;
  argv: string[];
  execArgv: string[];
  watchMode: boolean;
  watchSession: string | null;
  watchCommand: string | null;
  existsBefore: boolean;
  previousHash: string | null;
  nextHash: string | null;
  previousBytes: number | null;
  nextBytes: number | null;
  changedPathCount: number | null;
  hasMetaBefore: boolean;
  hasMetaAfter: boolean;
  gatewayModeBefore: string | null;
  gatewayModeAfter: string | null;
  suspicious: string[];
  /**
   * The per-agent files this write changed. In files-only mode an agent create,
   * delete or edit leaves the root document byte-identical, so without this the
   * audit trail records a write that appears to have changed nothing (#663).
   */
  agentFiles: AgentFileMutationRecord[];
  errorCode?: string;
  errorMessage?: string;
};

export type ParseConfigJson5Result = { ok: true; parsed: unknown } | { ok: false; error: string };
export type ConfigWriteOptions = {
  /**
   * Read-time env snapshot used to validate `${VAR}` restoration decisions.
   * If omitted, write falls back to current process env.
   */
  envSnapshotForRestore?: Record<string, string | undefined>;
  /**
   * Optional safety check: only use envSnapshotForRestore when writing the
   * same config file path that produced the snapshot.
   */
  expectedConfigPath?: string;
  /**
   * Paths that must be explicitly removed from the persisted file payload,
   * even if schema/default normalization reintroduces them.
   */
  unsetPaths?: string[][];
  /** Agent files to remove as part of this exact config transaction. */
  agentFileDeleteIds?: readonly string[];
  /** Tombstoned agent ids to revive as part of this exact config transaction. */
  agentFileReviveIds?: readonly string[];
  /**
   * Ids whose entry in this candidate is the WHOLE entry, so it replaces the
   * agent's file rather than patching it (#663). Only for a writer that holds
   * the complete registration without holding the complete roster; a writer
   * whose roster already covers every file-backed agent needs nothing here.
   */
  agentFileAuthoritativeIds?: readonly string[];
  /** Full read-time source graph. The writer always verifies it under lock. */
  expectedConfigSource?: ConfigSourceIdentity;
  /** Exact active path-bound lease for deliberate nested plugin/core writes. */
  configWriteLease?: ConfigWriteLease;
  /**
   * Who is writing, for the `Config overwrite:` line.
   *
   * Without it that line names the file and the hashes and nothing else, so an
   * unexpected boot write can only be attributed by ADJACENCY -- "it happened
   * half a second after this other log line". That has now misattributed the
   * same boot write three times (verify-09's report, the round's follow-up, and
   * a source review that ruled out all three named suspects). A writer that
   * cannot be named cannot be fixed, so every caller that can name itself
   * should.
   */
  writerLabel?: string;
};

export type ReadConfigFileSnapshotForWriteOptions = {
  /**
   * Carried straight into the returned `writeOptions`, so a caller that takes
   * its baseline here names itself in the `Config overwrite:` and `agent-files:`
   * lines without having to remember to merge a label in at the write. Every
   * typed RPC write path was reading `writer=unlabelled` until this existed
   * (#664), which is the same "a writer that cannot be named cannot be fixed"
   * problem `writerLabel` was added for.
   */
  writerLabel?: string;
};

export type ReadConfigFileSnapshotForWriteResult = {
  snapshot: ConfigFileSnapshot;
  writeOptions: ConfigWriteOptions;
};

export type RawConfigStructuralWritePlan<T> = {
  /** Exact next root document. Literal `${VAR}` and `$include` syntax is preserved by the caller. */
  raw: string;
  /** Full agent view to stage while the root document is still unchanged. */
  agentConfig?: PlayerOneConfig;
  /** Entries which must exist byte-for-value in the file store before root replacement. */
  requiredAgentFileEntries?: readonly AgentEntry[];
  /** A durable artifact prepared before, and published only after, the root commit. */
  postCommitArtifact?: {
    targetPath: string;
    stagedPath: string;
    content: string;
  };
  result: T;
};

export type RawConfigStructuralTransactionOptions<T> = {
  label: string;
  mutate: (
    snapshot: ConfigFileSnapshot,
    context: { sourceIdentity: ConfigSourceIdentity },
  ) => RawConfigStructuralWritePlan<T> | Promise<RawConfigStructuralWritePlan<T>>;
  configWriteLease?: ConfigWriteLease;
};

type RawConfigPostCommitArtifact = NonNullable<RawConfigStructuralWritePlan<unknown>["postCommitArtifact"]>;

type ConfigWriteCommitResult = {
  sourceIdentity: ConfigSourceIdentity;
  sourceConfig: PlayerOneConfig;
};

export type RuntimeConfigSnapshotRefreshParams = {
  sourceConfig: PlayerOneConfig;
};

export type RuntimeConfigSnapshotRefreshHandler = {
  refresh: (params: RuntimeConfigSnapshotRefreshParams) => boolean | Promise<boolean>;
  clearOnRefreshFailure?: () => void;
};

export class ConfigRuntimeRefreshError extends Error {
  readonly code = "CONFIG_RUNTIME_REFRESH_FAILED";
  readonly persisted = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ConfigRuntimeRefreshError";
  }
}

class ConfigPersistedWriteError extends ConfigRuntimeRefreshError {
  constructor(
    readonly commit: ConfigWriteCommitResult,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Config was written and persisted, but post-commit finalization failed: ${detail}`, {
      cause,
    });
    this.name = "ConfigPersistedWriteError";
  }
}

function hashConfigRaw(raw: string | null): string {
  return hashConfigSourceRaw(raw);
}

/**
 * Best-effort hardening of the state dir on config writes: force owner rwx and
 * strip world access, but NEVER touch the group permission octet.
 *
 * On Linux, when the state dir carries POSIX ACLs, the group bits ARE the ACL
 * mask: rewriting them makes chmod recalculate the mask and silently revokes
 * the effective rights of every named ACL entry. The retired runtime principals
 * depended on exactly such entries (named `user:ocr-*:--x` traverse ACLs on the
 * state dir, granted by their helper until 0.3.206) and the previous blanket
 * chmod 0700 here collapsed those grants on every config write (observed live
 * on mai, 2026-07-31: principals lost traverse until the next spawn re-ran the
 * helper). Mirror security/fix.ts (see chmodCredentialsAndAgentState): from a
 * silent, recurring path, preserve the group octet (and setgid/sticky bits)
 * and tighten only the unambiguous bits. Full group tightening stays with the
 * explicit, operator-visible paths (`1p security audit --fix`, doctor).
 *
 * Exported for tests only.
 */
export async function tightenStateDirPermissionsIfNeeded(params: {
  configPath: string;
  env: NodeJS.ProcessEnv;
  homedir: () => string;
  fsModule: typeof fs;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const platform = params.platform ?? process.platform;
  if (platform === "win32") {
    return;
  }
  const stateDir = resolveStateDir(params.env, params.homedir);
  const configDir = path.dirname(params.configPath);
  // Through the comparison API: `configPath` reaches here through the caller's
  // own resolution (an existing candidate, or `PLAYER_ONE_CONFIG_PATH`), the
  // state dir through the canonical resolver, and a link between the two must
  // not stop the hardening running.
  if (!isSamePath(configDir, stateDir)) {
    return;
  }
  try {
    const stat = await params.fsModule.promises.stat(configDir);
    const mode = stat.mode & 0o7777;
    // Keep special bits and the group octet (the ACL mask position) verbatim;
    // owner becomes rwx, world access is removed.
    const target = (mode & 0o7070) | 0o700;
    if (target === mode) {
      return;
    }
    await params.fsModule.promises.chmod(configDir, target);
  } catch {
    // Best-effort hardening only; callers still need the config write to proceed.
  }
}

function formatConfigValidationFailure(pathLabel: string, issueMessage: string): string {
  const match = issueMessage.match(OPEN_DM_POLICY_ALLOW_FROM_RE);
  const policyPath = match?.groups?.policyPath?.trim();
  const allowPath = match?.groups?.allowPath?.trim();
  if (!policyPath || !allowPath) {
    return `Config validation failed: ${pathLabel}: ${issueMessage}`;
  }

  return [
    `Config validation failed: ${pathLabel}`,
    "",
    `Configuration mismatch: ${policyPath} is "open", but ${allowPath} does not include "*".`,
    "",
    "Fix with:",
    `  1p config set ${allowPath} '["*"]'`,
    "",
    "Or switch policy:",
    `  1p config set ${policyPath} "pairing"`,
  ].join("\n");
}

function configValidationIssueKey(issue: ConfigValidationIssue): string {
  return JSON.stringify([issue.path, issue.message]);
}

/**
 * A structural migration may not DEGRADE config validity, but it must not demand
 * validity it did not create.
 *
 * The runtime deliberately boots on a config that drifted out of schema after an
 * upgrade -- that is what `boot-sanitize.ts` exists for -- and every boot step
 * that repairs the shape on disk (the container reconcile, the legacy-key
 * migration, plugin auto-enable) runs AFTER the agent-files boot migration, the
 * one caller of the structural transaction. So a gate that demanded a strictly
 * valid snapshot refused exactly the configs the migration exists for, on every
 * boot, for ever.
 *
 * The guard that matters is this one: every issue the candidate carries must
 * already be carried by the snapshot it was derived from. Anything else is the
 * transaction's own doing and is refused as before. A clean snapshot passes an
 * empty `preexisting`, which reproduces the strict behaviour exactly.
 */
function assertStructuralMigrationIntroducedNoIssue(
  candidateIssues: readonly ConfigValidationIssue[],
  preexisting: readonly ConfigValidationIssue[],
  subject: string,
): void {
  const carried = new Set(preexisting.map(configValidationIssueKey));
  const introduced = candidateIssues.find((issue) => !carried.has(configValidationIssueKey(issue)));
  if (!introduced) {
    return;
  }
  throw new Error(
    `${formatConfigValidationFailure(introduced.path || "<root>", introduced.message || "invalid")}\n` +
      `(introduced by the structural migration in the ${subject}; the config it read was already invalid, ` +
      "so only issues the migration itself adds are refused)",
  );
}

function isNumericPathSegment(raw: string): boolean {
  return /^[0-9]+$/.test(raw);
}

function isWritePlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOwnObjectKey(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

const WRITE_PRUNED_OBJECT = Symbol("write-pruned-object");

type UnsetPathWriteResult = {
  changed: boolean;
  value: unknown;
};

function unsetPathForWriteAt(value: unknown, pathSegments: string[], depth: number): UnsetPathWriteResult {
  if (depth >= pathSegments.length) {
    return { changed: false, value };
  }
  const segment = pathSegments[depth];
  const isLeaf = depth === pathSegments.length - 1;

  if (Array.isArray(value)) {
    if (!isNumericPathSegment(segment)) {
      return { changed: false, value };
    }
    const index = Number.parseInt(segment, 10);
    if (!Number.isFinite(index) || index < 0 || index >= value.length) {
      return { changed: false, value };
    }
    if (isLeaf) {
      const next = value.slice();
      next.splice(index, 1);
      return { changed: true, value: next };
    }
    const child = unsetPathForWriteAt(value[index], pathSegments, depth + 1);
    if (!child.changed) {
      return { changed: false, value };
    }
    const next = value.slice();
    if (child.value === WRITE_PRUNED_OBJECT) {
      next.splice(index, 1);
    } else {
      next[index] = child.value;
    }
    return { changed: true, value: next };
  }

  if (isBlockedObjectKey(segment) || !isWritePlainObject(value) || !hasOwnObjectKey(value, segment)) {
    return { changed: false, value };
  }
  if (isLeaf) {
    const next: Record<string, unknown> = { ...value };
    delete next[segment];
    return {
      changed: true,
      value: Object.keys(next).length === 0 ? WRITE_PRUNED_OBJECT : next,
    };
  }

  const child = unsetPathForWriteAt(value[segment], pathSegments, depth + 1);
  if (!child.changed) {
    return { changed: false, value };
  }
  const next: Record<string, unknown> = { ...value };
  if (child.value === WRITE_PRUNED_OBJECT) {
    delete next[segment];
  } else {
    next[segment] = child.value;
  }
  return {
    changed: true,
    value: Object.keys(next).length === 0 ? WRITE_PRUNED_OBJECT : next,
  };
}

function unsetPathForWrite(root: PlayerOneConfig, pathSegments: string[]): { changed: boolean; next: PlayerOneConfig } {
  if (pathSegments.length === 0) {
    return { changed: false, next: root };
  }
  const result = unsetPathForWriteAt(root, pathSegments, 0);
  if (!result.changed) {
    return { changed: false, next: root };
  }
  if (result.value === WRITE_PRUNED_OBJECT) {
    return { changed: true, next: {} };
  }
  if (isWritePlainObject(result.value)) {
    return { changed: true, next: coerceConfig(result.value) };
  }
  return { changed: false, next: root };
}

export function resolveConfigSnapshotHash(snapshot: { hash?: string; raw?: string | null }): string | null {
  if (typeof snapshot.hash === "string") {
    const trimmed = snapshot.hash.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  if (typeof snapshot.raw !== "string") {
    return null;
  }
  return hashConfigRaw(snapshot.raw);
}

function coerceConfig(value: unknown): PlayerOneConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as PlayerOneConfig;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasConfigMeta(value: unknown): boolean {
  if (!isPlainObject(value)) {
    return false;
  }
  const meta = value.meta;
  return isPlainObject(meta);
}

function resolveGatewayMode(value: unknown): string | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const gateway = value.gateway;
  if (!isPlainObject(gateway) || typeof gateway.mode !== "string") {
    return null;
  }
  const trimmed = gateway.mode.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cloneUnknown<T>(value: T): T {
  return structuredClone(value);
}

function createMergePatch(base: unknown, target: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(target)) {
    return cloneUnknown(target);
  }

  const patch: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(base), ...Object.keys(target)]);
  for (const key of keys) {
    const hasBase = key in base;
    const hasTarget = key in target;
    if (!hasTarget) {
      patch[key] = null;
      continue;
    }
    const targetValue = target[key];
    if (!hasBase) {
      patch[key] = cloneUnknown(targetValue);
      continue;
    }
    const baseValue = base[key];
    if (isPlainObject(baseValue) && isPlainObject(targetValue)) {
      const childPatch = createMergePatch(baseValue, targetValue);
      if (isPlainObject(childPatch) && Object.keys(childPatch).length === 0) {
        continue;
      }
      patch[key] = childPatch;
      continue;
    }
    if (!isDeepStrictEqual(baseValue, targetValue)) {
      patch[key] = cloneUnknown(targetValue);
    }
  }
  return patch;
}

function collectEnvRefPaths(value: unknown, path: string, output: Map<string, string>): void {
  if (typeof value === "string") {
    if (containsEnvVarReference(value)) {
      output.set(path, value);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectEnvRefPaths(item, `${path}[${index}]`, output);
    });
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      collectEnvRefPaths(child, childPath, output);
    }
  }
}

/**
 * Every path at which `target` differs from `base`: dots for object keys,
 * brackets for array indexes, and a key added or removed is its own path. Also
 * how `mutateConfigFile` tells a change it may apply again from one another
 * writer made to the same key.
 */
export function collectChangedPaths(base: unknown, target: unknown, path: string, output: Set<string>): void {
  if (Array.isArray(base) && Array.isArray(target)) {
    const max = Math.max(base.length, target.length);
    for (let index = 0; index < max; index += 1) {
      const childPath = path ? `${path}[${index}]` : `[${index}]`;
      if (index >= base.length || index >= target.length) {
        output.add(childPath);
        continue;
      }
      collectChangedPaths(base[index], target[index], childPath, output);
    }
    return;
  }
  if (isPlainObject(base) && isPlainObject(target)) {
    const keys = new Set([...Object.keys(base), ...Object.keys(target)]);
    for (const key of keys) {
      const childPath = path ? `${path}.${key}` : key;
      const hasBase = key in base;
      const hasTarget = key in target;
      if (!hasTarget || !hasBase) {
        output.add(childPath);
        continue;
      }
      collectChangedPaths(base[key], target[key], childPath, output);
    }
    return;
  }
  if (!isDeepStrictEqual(base, target)) {
    output.add(path);
  }
}

function parentPath(value: string): string {
  if (!value) {
    return "";
  }
  if (value.endsWith("]")) {
    const index = value.lastIndexOf("[");
    return index > 0 ? value.slice(0, index) : "";
  }
  const index = value.lastIndexOf(".");
  return index >= 0 ? value.slice(0, index) : "";
}

function isPathChanged(path: string, changedPaths: Set<string>): boolean {
  if (changedPaths.has(path)) {
    return true;
  }
  let current = parentPath(path);
  while (current) {
    if (changedPaths.has(current)) {
      return true;
    }
    current = parentPath(current);
  }
  return changedPaths.has("");
}

function restoreEnvRefsFromMap(
  value: unknown,
  path: string,
  envRefMap: Map<string, string>,
  changedPaths: Set<string>,
): unknown {
  if (typeof value === "string") {
    if (!isPathChanged(path, changedPaths)) {
      const original = envRefMap.get(path);
      if (original !== undefined) {
        return original;
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item, index) => {
      const updated = restoreEnvRefsFromMap(item, `${path}[${index}]`, envRefMap, changedPaths);
      if (updated !== item) {
        changed = true;
      }
      return updated;
    });
    return changed ? next : value;
  }
  if (isPlainObject(value)) {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const childPath = path ? `${path}.${key}` : key;
      const updated = restoreEnvRefsFromMap(child, childPath, envRefMap, changedPaths);
      if (updated !== child) {
        changed = true;
      }
      next[key] = updated;
    }
    return changed ? next : value;
  }
  return value;
}

/**
 * Where the config audit log lives. Exported for the one non-io writer of an
 * audit record: the player-one-rename migration, whose rename of the config FILE
 * itself is attributed here rather than left as a digest that moved paths
 * with no explanation (`migrations/2026-09-01-player-one-rename.ts`).
 */
export function resolveConfigAuditLogPath(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  return path.join(resolveStateDir(env, homedir), "logs", CONFIG_AUDIT_LOG_FILENAME);
}

function resolveConfigWriteSuspiciousReasons(params: {
  existsBefore: boolean;
  previousBytes: number | null;
  nextBytes: number | null;
  hasMetaBefore: boolean;
  gatewayModeBefore: string | null;
  gatewayModeAfter: string | null;
}): string[] {
  const reasons: string[] = [];
  if (!params.existsBefore) {
    return reasons;
  }
  if (
    typeof params.previousBytes === "number" &&
    typeof params.nextBytes === "number" &&
    params.previousBytes >= 512 &&
    params.nextBytes < Math.floor(params.previousBytes * 0.5)
  ) {
    reasons.push(`size-drop:${params.previousBytes}->${params.nextBytes}`);
  }
  if (!params.hasMetaBefore) {
    reasons.push("missing-meta-before-write");
  }
  if (params.gatewayModeBefore && !params.gatewayModeAfter) {
    reasons.push("gateway-mode-removed");
  }
  return reasons;
}

async function appendConfigWriteAuditRecord(
  deps: Required<ConfigIoDeps>,
  record: ConfigWriteAuditRecord,
): Promise<void> {
  try {
    const auditPath = resolveConfigAuditLogPath(deps.env, deps.homedir);
    await deps.fs.promises.mkdir(path.dirname(auditPath), { recursive: true, mode: 0o700 });
    await deps.fs.promises.appendFile(auditPath, `${JSON.stringify(record)}\n`, {
      encoding: "utf-8",
      mode: 0o600,
    });
  } catch {
    // best-effort
  }
}

async function maintainConfigBackupsFromRaw(params: {
  configPath: string;
  previousRaw: string | null;
  deps: Required<ConfigIoDeps>;
}): Promise<void> {
  if (params.previousRaw === null) {
    return;
  }
  const ioFs = params.deps.fs.promises;
  const dir = path.dirname(params.configPath);
  const tmp = path.join(dir, `.${path.basename(params.configPath)}.previous.${process.pid}.${crypto.randomUUID()}.tmp`);
  try {
    // Backup maintenance happens only after the root commit. The bytes copied
    // are the exact validated predecessor, not the newly committed root.
    await ioFs.writeFile(tmp, params.previousRaw, { encoding: "utf-8", mode: 0o600 });
    const tmpHandle = await ioFs.open(tmp, "r+");
    try {
      await tmpHandle.sync();
    } finally {
      await tmpHandle.close().catch(() => undefined);
    }
    // Do not mutate the existing ring until the immediate predecessor is
    // durable. A temp-write/fsync failure must leave every existing backup
    // byte-identical.
    // Dated copies first: this captures the predecessor the runtime actually
    // loaded, before the ring shifts and starts losing time-depth.
    await retainDatedConfigBackup({ configPath: params.configPath, ioFs });
    await rotateConfigBackups(params.configPath, ioFs);
    try {
      await ioFs.rename(tmp, `${params.configPath}.bak`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EEXIST") {
        throw error;
      }
      await ioFs.copyFile(tmp, `${params.configPath}.bak`);
      await ioFs.unlink(tmp).catch(() => undefined);
    }
    await hardenBackupPermissions(params.configPath, ioFs);
    await cleanOrphanBackups(params.configPath, ioFs);
  } catch {
    // Backups remain best-effort and never turn a durable root commit into a
    // reported write failure.
  } finally {
    await ioFs.unlink(tmp).catch(() => undefined);
  }
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return (
    process.platform === "win32" &&
    (code === "EACCES" ||
      code === "EBADF" ||
      code === "EINVAL" ||
      code === "EISDIR" ||
      code === "ENOTSUP" ||
      code === "EPERM")
  );
}

async function syncConfigFilePath(filePath: string, ioFs: typeof fs.promises): Promise<void> {
  const handle = await ioFs.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function syncConfigDirectory(directoryPath: string, ioFs: typeof fs.promises): Promise<void> {
  let handle: Awaited<ReturnType<typeof ioFs.open>>;
  try {
    handle = await ioFs.open(directoryPath, "r");
  } catch (error) {
    if (isUnsupportedDirectorySyncError(error)) {
      return;
    }
    throw error;
  }
  try {
    await handle.sync();
  } catch (error) {
    if (!isUnsupportedDirectorySyncError(error)) {
      throw error;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function assertConfigArtifactPathSafe(params: {
  artifactPath: string;
  configPath: string;
  protectedSources: readonly ConfigSourceIdentity[];
  deps: Required<ConfigIoDeps>;
}): Promise<void> {
  const artifactPath = path.resolve(params.artifactPath);
  const configPath = path.resolve(params.configPath);
  if (path.dirname(artifactPath) !== path.dirname(configPath) || artifactPath === configPath) {
    throw new Error("config structural transaction artifacts must be config-directory siblings");
  }
  const protectedPaths = new Set<string>([configPath]);
  for (const source of params.protectedSources) {
    protectedPaths.add(path.resolve(source.canonicalPath));
    for (const include of source.includes) {
      protectedPaths.add(path.resolve(include.canonicalPath));
    }
  }
  if (protectedPaths.has(artifactPath)) {
    throw new ConfigWriteConflictError(
      "A config migration artifact collides with a config source; choose a different include path and retry.",
    );
  }

  let artifactRealPath: string;
  let artifactStat: fs.Stats;
  try {
    [artifactRealPath, artifactStat] = await Promise.all([
      params.deps.fs.promises.realpath(artifactPath),
      params.deps.fs.promises.stat(artifactPath),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    throw error;
  }
  const resolvedArtifactRealPath = path.resolve(artifactRealPath);
  for (const protectedPath of protectedPaths) {
    let protectedRealPath: string;
    let protectedStat: fs.Stats;
    try {
      [protectedRealPath, protectedStat] = await Promise.all([
        params.deps.fs.promises.realpath(protectedPath),
        params.deps.fs.promises.stat(protectedPath),
      ]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue;
      }
      throw error;
    }
    if (
      resolvedArtifactRealPath === path.resolve(protectedRealPath) ||
      (artifactStat.dev === protectedStat.dev && artifactStat.ino === protectedStat.ino)
    ) {
      throw new ConfigWriteConflictError(
        "A config migration artifact aliases a config source; remove the alias and retry.",
      );
    }
  }
}

async function prepareRawConfigPostCommitArtifact(params: {
  artifact: RawConfigPostCommitArtifact;
  configPath: string;
  protectedSources: readonly ConfigSourceIdentity[];
  deps: Required<ConfigIoDeps>;
}): Promise<void> {
  const { artifact, configPath, protectedSources, deps } = params;
  const targetPath = path.resolve(artifact.targetPath);
  const stagedPath = path.resolve(artifact.stagedPath);
  if (targetPath === stagedPath || path.dirname(targetPath) !== path.dirname(stagedPath)) {
    throw new Error("config structural transaction artifact paths must be distinct siblings");
  }
  await assertConfigArtifactPathSafe({
    artifactPath: targetPath,
    configPath,
    protectedSources,
    deps,
  });
  await assertConfigArtifactPathSafe({
    artifactPath: stagedPath,
    configPath,
    protectedSources,
    deps,
  });
  await deps.fs.promises.mkdir(path.dirname(stagedPath), { recursive: true, mode: 0o700 });
  const tmp = `${stagedPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  let staged = false;
  try {
    await deps.fs.promises.writeFile(tmp, artifact.content, {
      encoding: "utf-8",
      mode: 0o600,
    });
    const handle = await deps.fs.promises.open(tmp, "r+");
    try {
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
    if (deps.fs.existsSync(stagedPath)) {
      throw new ConfigWriteConflictError("A prior config migration artifact is still staged; recover it and retry.");
    }
    await deps.fs.promises.rename(tmp, stagedPath);
    staged = true;
    await syncConfigDirectory(path.dirname(stagedPath), deps.fs.promises);
  } catch (error) {
    if (staged) {
      await cleanupRawConfigPostCommitArtifact({ artifact, deps });
    }
    throw error;
  } finally {
    await deps.fs.promises.unlink(tmp).catch(() => undefined);
  }
}

async function cleanupRawConfigPostCommitArtifact(params: {
  artifact: RawConfigPostCommitArtifact;
  deps: Required<ConfigIoDeps>;
}): Promise<void> {
  try {
    const current = await params.deps.fs.promises.readFile(params.artifact.stagedPath, "utf-8");
    if (current === params.artifact.content) {
      await params.deps.fs.promises.unlink(params.artifact.stagedPath);
      await syncConfigDirectory(path.dirname(params.artifact.stagedPath), params.deps.fs.promises);
    }
  } catch {
    // Missing or externally replaced staging data is not ours to remove.
  }
}

async function publishRawConfigPostCommitArtifact(params: {
  artifact: RawConfigPostCommitArtifact;
  configPath: string;
  protectedSources: readonly ConfigSourceIdentity[];
  deps: Required<ConfigIoDeps>;
}): Promise<void> {
  const { artifact, configPath, protectedSources, deps } = params;
  await assertConfigArtifactPathSafe({
    artifactPath: artifact.targetPath,
    configPath,
    protectedSources,
    deps,
  });
  await assertConfigArtifactPathSafe({
    artifactPath: artifact.stagedPath,
    configPath,
    protectedSources,
    deps,
  });
  // Never fall back to copy-over-target. copyFile follows a symlink or hardlink
  // alias introduced at the call boundary and could overwrite 1p.json.
  // Keeping the durable pending artifact is the safe, boot-recoverable failure.
  await deps.fs.promises.rename(artifact.stagedPath, artifact.targetPath);
  await deps.fs.promises.chmod(artifact.targetPath, 0o600).catch(() => undefined);
  await syncConfigDirectory(path.dirname(artifact.targetPath), deps.fs.promises);
}

export type ConfigIoDeps = {
  fs?: typeof fs;
  json5?: typeof JSON5;
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
  configPath?: string;
  logger?: Pick<typeof console, "error" | "warn">;
};

/**
 * One line for every warning a validation returned, so the notice is a single
 * tagged log line rather than a header with untagged continuation lines.
 */
function formatConfigWarningsLine(warnings: ReadonlyArray<{ path?: string; message: string }>): string {
  const items = warnings.map(
    (warning) => `${sanitizeTerminalText(warning.path || "<root>")}: ${sanitizeTerminalText(warning.message)}`,
  );
  return `Config warnings (${items.length}): ${items.join("; ")}`;
}

function warnOnConfigMiskeys(raw: unknown, logger: Pick<typeof console, "warn">): void {
  if (!raw || typeof raw !== "object") {
    return;
  }
  const gateway = (raw as Record<string, unknown>).gateway;
  if (!gateway || typeof gateway !== "object") {
    return;
  }
  if ("token" in (gateway as Record<string, unknown>)) {
    logger.warn('Config uses "gateway.token". This key is ignored; use "gateway.auth.token" instead.');
  }
}

function stampConfigVersion(cfg: PlayerOneConfig, previousRevision?: unknown): PlayerOneConfig {
  const now = nextConfigRevision(previousRevision);
  return {
    ...cfg,
    meta: {
      ...cfg.meta,
      lastTouchedVersion: VERSION,
      lastTouchedAt: now,
    },
  };
}

function warnIfConfigFromFuture(cfg: PlayerOneConfig, logger: Pick<typeof console, "warn">): void {
  const touched = cfg.meta?.lastTouchedVersion;
  if (!touched) {
    return;
  }
  if (shouldWarnOnTouchedVersion(VERSION, touched)) {
    logger.warn(`Config was last written by a newer Player One (${touched}); current version is ${VERSION}.`);
  }
}

const warnedPluginOnlyAllowlists = new Set<string>();

export function resetPluginOnlyAllowlistWarningsForTests(): void {
  warnedPluginOnlyAllowlists.clear();
}

function isNonCoreOnlyAllowlist(allow: readonly string[] | undefined): string[] | null {
  if (!Array.isArray(allow) || allow.length === 0) {
    return null;
  }
  const normalized = normalizeToolList(allow);
  if (normalized.length === 0) {
    return null;
  }
  for (const entry of normalized) {
    if (entry === "*") {
      return null;
    }
    if (expandToolGroups([entry]).some((tool) => isKnownCoreToolId(tool))) {
      return null;
    }
  }
  return normalized;
}

function warnOnceOnPluginOnlyToolAllowlists(cfg: PlayerOneConfig, logger: Pick<typeof console, "warn">): void {
  const check = (scope: string, allow: readonly string[] | undefined) => {
    const entries = isNonCoreOnlyAllowlist(allow);
    if (!entries) {
      return;
    }
    const key = `${scope}:${entries.join(",")}`;
    if (warnedPluginOnlyAllowlists.has(key)) {
      return;
    }
    warnedPluginOnlyAllowlists.add(key);
    logger.warn(
      `Config "${scope}" names no core tools (${entries.join(", ")}). Allowlists without core tools are now enforced strictly instead of falling open to all core tools; use "alsoAllow" (or include the core tools you need) to keep core tools alongside plugin tools.`,
    );
  };

  check("tools.allow", cfg.tools?.allow);
  if (cfg.tools?.byProvider) {
    for (const [provider, policy] of Object.entries(cfg.tools.byProvider)) {
      check(`tools.byProvider.${provider}.allow`, policy?.allow);
    }
  }
  for (const agent of cfg.agents?.list ?? []) {
    if (!agent?.id) {
      continue;
    }
    check(`agents.${agent.id}.tools.allow`, agent.tools?.allow);
    if (agent.tools?.byProvider) {
      for (const [provider, policy] of Object.entries(agent.tools.byProvider)) {
        check(`agents.${agent.id}.tools.byProvider.${provider}.allow`, policy?.allow);
      }
    }
  }
}

function resolveConfigPathForDeps(deps: Required<ConfigIoDeps>): string {
  if (deps.configPath) {
    return deps.configPath;
  }
  return resolveConfigPath(deps.env, resolveStateDir(deps.env, deps.homedir));
}

// `config/io`, not `config`: the console drops a message prefix that repeats
// its tag, and `Config overwrite:` is the string people grep the journal for.
const configIoLog = createSubsystemLogger("config/io");

function configLogLine(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") {
        return arg;
      }
      if (arg instanceof Error) {
        return `${arg.name}: ${arg.message}`;
      }
      return inspect(arg, { breakLength: Infinity, depth: 4 });
    })
    .join(" ")
    .replace(/\s*\r?\n\s*/g, " | ");
}

/**
 * The config module's own logger, in the console shape its readers and writers
 * take (`ConfigIoDeps.logger`, the agent-file composer and migration). Their
 * notices (`Config overwrite:`, `Config warnings:`, `agent-files:`, recovery and
 * anomaly lines) go out tagged `[config/io]`, one line each, like every other
 * subsystem's, instead of as raw console lines: an untagged line in the gateway
 * log is what a log-privacy check counts as unaccounted for.
 */
export const configLogger: Pick<typeof console, "info" | "warn" | "error"> = {
  info: (...args: unknown[]) => emitConfigLog("info", args),
  warn: (...args: unknown[]) => emitConfigLog("warn", args),
  error: (...args: unknown[]) => emitConfigLog("error", args),
};

let configLogEmitting = false;

function emitConfigLog(level: "info" | "warn" | "error", args: unknown[]): void {
  // Logging is synchronous, so the only line that can arrive while one is being
  // written comes from the logger resolving its console settings: with no
  // `logging` section it loads this same config, which repeats the notice.
  if (configLogEmitting) {
    return;
  }
  configLogEmitting = true;
  try {
    configIoLog[level](configLogLine(args));
  } finally {
    configLogEmitting = false;
  }
}

/**
 * JSON5 as config io reads it: `JSON.parse` first, JSON5 only for a file that is
 * not plain JSON. The runtime writes the config as JSON, and JSON5's parser is
 * many times slower: a config.get, the config.patch after it and the watcher's
 * reload read and parse the 47 KB file ten times (measured on a copy of mai's
 * config), inside the event-loop blocks each write caused there. A hand-edited file with comments or trailing commas still parses, and
 * an invalid one still fails with JSON5's own error.
 */
const CONFIG_JSON5: typeof JSON5 = {
  ...JSON5,
  parse: ((text: string, reviver?: Parameters<typeof JSON5.parse>[1]) =>
    reviver ? JSON5.parse(text, reviver) : parseJsonWithJson5Fallback(text)) as typeof JSON5.parse,
};

function normalizeDeps(overrides: ConfigIoDeps = {}): Required<ConfigIoDeps> {
  return {
    fs: overrides.fs ?? fs,
    json5: overrides.json5 ?? CONFIG_JSON5,
    env: overrides.env ?? process.env,
    homedir: overrides.homedir ?? (() => resolveRequiredHomeDir(overrides.env ?? process.env, os.homedir)),
    configPath: overrides.configPath ?? "",
    logger: overrides.logger ?? configLogger,
  };
}

function maybeLoadDotEnvForConfig(env: NodeJS.ProcessEnv): void {
  // Only hydrate the state dir's .env for the real process env (never the
  // working directory's: infra/dotenv.ts). Callers using injected env objects
  // (tests/diagnostics) should stay isolated.
  if (env !== process.env) {
    return;
  }
  loadDotEnv({ quiet: true });
}

export function parseConfigJson5(
  raw: string,
  json5: { parse: (value: string) => unknown } = CONFIG_JSON5,
): ParseConfigJson5Result {
  try {
    return { ok: true, parsed: json5.parse(raw) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

type ConfigReadResolution = {
  resolvedConfigRaw: unknown;
  envSnapshotForRestore: Record<string, string | undefined>;
  envWarnings: EnvSubstitutionWarning[];
};

type ConfigIncludeIdentityCollector = Map<string, ConfigSourceFileIdentity>;

function createConfigSourceIdentity(params: {
  configPath: string;
  exists: boolean;
  raw: string | null;
  includes?: ConfigIncludeIdentityCollector;
  deps: Required<ConfigIoDeps>;
}): ConfigSourceIdentity {
  const agentFiles = readAgentFilesSourceState(params.deps.env, params.deps.fs);
  return {
    canonicalPath: canonicalizeConfigPathSync(params.configPath, params.deps.fs),
    exists: params.exists,
    rootRawHash: hashConfigRaw(params.raw),
    includes: [...(params.includes?.values() ?? [])],
    agentFilesMode: agentFiles.mode,
    agentFilesPresent: agentFiles.hasConfigSources,
    agentFilesHash: agentFiles.hash,
  };
}

function assertNonAgentConfigSourcesUnchanged(params: {
  expected: ConfigSourceIdentity;
  actual: ConfigSourceIdentity;
  phase: string;
}): void {
  assertConfigSourceUnchanged({
    expected: {
      ...params.expected,
      agentFilesMode: params.actual.agentFilesMode,
      agentFilesPresent: params.actual.agentFilesPresent,
      agentFilesHash: params.actual.agentFilesHash,
    },
    actual: params.actual,
    phase: params.phase,
  });
}

function resolveConfigIncludesForRead(
  parsed: unknown,
  configPath: string,
  deps: Required<ConfigIoDeps>,
  includeIdentities?: ConfigIncludeIdentityCollector,
): unknown {
  return resolveConfigIncludes(parsed, configPath, {
    readFile: (candidate) => deps.fs.readFileSync(candidate, "utf-8"),
    readFileWithGuards: ({ includePath, resolvedPath, rootRealDir }) => {
      const raw = readConfigIncludeFileWithGuards({
        includePath,
        resolvedPath,
        rootRealDir,
        ioFs: deps.fs,
      });
      includeIdentities?.set(canonicalizeConfigPathSync(resolvedPath, deps.fs), {
        canonicalPath: canonicalizeConfigPathSync(resolvedPath, deps.fs),
        exists: true,
        rawHash: hashConfigRaw(raw),
      });
      return raw;
    },
    parseJson: (raw) => deps.json5.parse(raw),
  });
}

/**
 * The config file as the runtime parses it, for a cheap projection that must
 * agree with the runtime about what it says: JSON first and JSON5 for a
 * hand-edited file, `$include`s resolved with the loader's guards, and the
 * per-agent files composed into `agents.list`. Nothing else the loader does
 * (no env substitution, no validation, no defaults, no side effects).
 *
 * The one owner of that read for the projections built on it, the agent
 * registry above all (`agents/policy/agent-entry-cache.ts`): reading the file
 * with a strict `JSON.parse` and no includes, as it did until 2026-10-20, made
 * the registry disagree with the runtime about which agents exist, and so
 * about which are jailed. Throws when the file cannot be read or parsed.
 */
export function readConfigSourceForProjection(configPath: string): Record<string, unknown> {
  const deps = normalizeDeps({ configPath });
  const parsed = deps.json5.parse(deps.fs.readFileSync(configPath, "utf-8"));
  const resolved = resolveConfigIncludesForRead(parsed, configPath, deps);
  if (!resolved || typeof resolved !== "object" || Array.isArray(resolved)) {
    throw new Error(`config at ${configPath} is not an object`);
  }
  return composeAgentsListFromFiles(resolved as PlayerOneConfig, { env: deps.env }) as Record<string, unknown>;
}

function resolveConfigForRead(resolvedIncludes: unknown, env: NodeJS.ProcessEnv): ConfigReadResolution {
  // Apply config.env to process.env BEFORE substitution so ${VAR} can reference config-defined vars.
  if (resolvedIncludes && typeof resolvedIncludes === "object" && "env" in resolvedIncludes) {
    applyConfigEnvVars(resolvedIncludes as PlayerOneConfig, env);
  }

  // Collect missing env var references as warnings instead of throwing,
  // so non-critical config sections with unset vars don't crash the runtime.
  const envWarnings: EnvSubstitutionWarning[] = [];
  return {
    resolvedConfigRaw: resolveConfigEnvVars(resolvedIncludes, env, {
      onMissing: (w) => envWarnings.push(w),
    }),
    // Capture env snapshot after substitution for write-time ${VAR} restoration.
    envSnapshotForRestore: { ...env } as Record<string, string | undefined>,
    envWarnings,
  };
}

type ReadConfigFileSnapshotInternalResult = {
  snapshot: ConfigFileSnapshot;
  sourceIdentity: ConfigSourceIdentity;
  envSnapshotForRestore?: Record<string, string | undefined>;
};

function registerSnapshotSourceLineage(
  result: ReadConfigFileSnapshotInternalResult,
): ReadConfigFileSnapshotInternalResult {
  if (result.snapshot.valid) {
    registerConfigSourceLineage(
      result.sourceIdentity,
      result.snapshot.parsed,
      result.snapshot.resolved,
      result.snapshot.config,
    );
  }
  return result;
}

// Apply the runtime defaults + normalization a valid config snapshot carries.
// Shared so the boot-sanitize path produces the exact same shape as a normal
// valid read.
function finalizeSnapshotConfig(validatedConfig: PlayerOneConfig): PlayerOneConfig {
  // The compaction and context-pruning defaults ride here as well as in
  // loadConfig(): a snapshot config is what the gateway pins as its runtime
  // view after a sanitised boot, and what every secrets refresh re-derives
  // from after a config write. Without them a tenant that never wrote
  // agents.defaults.compaction.mode ran pi's own compactor from the first
  // config write onwards (tenant-1a2b3c4e, 2026-09-13: 37 of 37 compaction
  // entries fromHook=false), while loadConfig() on the same file said
  // "safeguard".
  const snapshotConfig = normalizeConfigPaths(
    // Talk takes no key of its own: it speaks on the provider's connection
    // (one-provider-connection, phase 6), so nothing reads ELEVENLABS_API_KEY
    // or the shell's profile files into it any more.
    applyTalkConfigNormalization(
      applyModelDefaults(
        applyCompactionDefaults(
          applySentryDefaults(
            applyAgentDefaults(applySessionDefaults(applyLoggingDefaults(applyMessageDefaults(validatedConfig)))),
          ),
        ),
      ),
    ),
  );
  normalizeExecSafeBinProfilesInConfig(snapshotConfig);
  return snapshotConfig;
}

// Operators can force the strict (fatal-on-invalid) boot behavior by setting
// this -- e.g. if they would rather crash-loop than boot on a sanitized config.
function isBootConfigSanitizeDisabled(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.PLAYER_ONE_DISABLE_BOOT_CONFIG_SANITIZE?.trim());
}

export function createConfigIO(overrides: ConfigIoDeps = {}) {
  const deps = normalizeDeps(overrides);
  const requestedConfigPath = resolveConfigPathForDeps(deps);
  const candidatePaths = deps.configPath
    ? [requestedConfigPath]
    : resolveDefaultConfigCandidates(deps.env, deps.homedir);
  const configPath = candidatePaths.find((candidate) => deps.fs.existsSync(candidate)) ?? requestedConfigPath;

  let configRecoveryAttempted = false;

  // Full-schema gate for schema-invalid recovery triggers: a destructive
  // backup swap is only worth it when the backup would itself load cleanly.
  // If every backup fails validation the same way, the failure is
  // environmental (wrong user, blocked plugin dirs, missing mounts) and the
  // live file must be left alone. Runs the same parse -> includes -> env
  // substitution -> plugin validation pipeline as a real load, but against a
  // COPY of the environment: resolveConfigForRead applies config.env to the
  // env object it is given, and a merely-candidate config must not leak env
  // vars into this process.
  function candidateValidatesCleanly(candidateRaw: string): boolean {
    try {
      const parsedRes = parseConfigJson5(candidateRaw, deps.json5);
      if (!parsedRes.ok) {
        return false;
      }
      const envCopy = { ...deps.env };
      const readResolution = resolveConfigForRead(
        resolveConfigIncludesForRead(parsedRes.parsed, configPath, deps),
        envCopy,
      );
      return validateConfigObjectWithPlugins(readResolution.resolvedConfigRaw, { env: envCopy }).ok;
    } catch {
      return false;
    }
  }

  function loadConfig(): PlayerOneConfig {
    try {
      maybeLoadDotEnvForConfig(deps.env);
      if (!deps.fs.existsSync(configPath)) {
        if (shouldEnableShellEnvFallback(deps.env) && !shouldDeferShellEnvFallback(deps.env)) {
          loadShellEnvFallback({
            enabled: true,
            env: deps.env,
            expectedKeys: SHELL_ENV_EXPECTED_KEYS,
            logger: deps.logger,
            timeoutMs: resolveShellEnvFallbackTimeoutMs(deps.env),
          });
        }
        const emptyConfig: PlayerOneConfig = {};
        registerConfigSourceLineage(
          createConfigSourceIdentity({
            configPath,
            exists: false,
            raw: null,
            deps,
          }),
          emptyConfig,
        );
        return emptyConfig;
      }
      const raw = deps.fs.readFileSync(configPath, "utf-8");
      const parsed = deps.json5.parse(raw);
      const includeIdentities: ConfigIncludeIdentityCollector = new Map();
      const readResolution = resolveConfigForRead(
        resolveConfigIncludesForRead(parsed, configPath, deps, includeIdentities),
        deps.env,
      );
      const sourceIdentity = createConfigSourceIdentity({
        configPath,
        exists: true,
        raw,
        includes: includeIdentities,
        deps,
      });
      const resolvedConfig = readResolution.resolvedConfigRaw;
      for (const w of readResolution.envWarnings) {
        deps.logger.warn(
          `Config (${configPath}): missing env var "${w.varName}" at ${w.configPath} — feature using this value will be unavailable`,
        );
      }
      warnOnConfigMiskeys(resolvedConfig, deps.logger);
      if (typeof resolvedConfig !== "object" || resolvedConfig === null) {
        return {};
      }
      const preValidationDuplicates = findDuplicateAgentDirs(resolvedConfig as PlayerOneConfig, {
        env: deps.env,
        homedir: deps.homedir,
      });
      if (preValidationDuplicates.length > 0) {
        throw new DuplicateAgentDirError(preValidationDuplicates);
      }
      const validated = validateConfigObjectWithPlugins(resolvedConfig);
      if (!validated.ok) {
        const details = validated.issues
          .map((iss) => `- ${sanitizeTerminalText(iss.path || "<root>")}: ${sanitizeTerminalText(iss.message)}`)
          .join("\n");
        if (!loggedInvalidConfigs.has(configPath)) {
          loggedInvalidConfigs.add(configPath);
          deps.logger.error(`Invalid config at ${configPath}:\\n${details}`);
        }
        const error = new Error(`Invalid config at ${configPath}:\n${details}`);
        (error as { code?: string; details?: string }).code = "INVALID_CONFIG";
        (error as { code?: string; details?: string }).details = details;
        throw error;
      }
      if (validated.warnings.length > 0) {
        deps.logger.warn(formatConfigWarningsLine(validated.warnings));
      }
      warnIfConfigFromFuture(validated.config, deps.logger);
      // Merge per-agent files (<state>/agents/<id>/agent.json) into
      // agents.list BEFORE the defaults pipeline so file-sourced entries get
      // the same defaults/normalization as array entries. No-op (same
      // reference) when PLAYER_ONE_AGENT_FILES is off or no files exist.
      const composedConfig = composeAgentsListFromFiles(validated.config, {
        env: deps.env,
        logger: deps.logger,
      });
      warnOnceOnPluginOnlyToolAllowlists(composedConfig, deps.logger);
      const cfg = applyTalkConfigNormalization(
        applyModelDefaults(
          applyCompactionDefaults(
            applySentryDefaults(
              applyAgentDefaults(applySessionDefaults(applyLoggingDefaults(applyMessageDefaults(composedConfig)))),
            ),
          ),
        ),
      );
      normalizeConfigPaths(cfg);
      normalizeExecSafeBinProfilesInConfig(cfg);

      const duplicates = findDuplicateAgentDirs(cfg, {
        env: deps.env,
        homedir: deps.homedir,
      });
      if (duplicates.length > 0) {
        throw new DuplicateAgentDirError(duplicates);
      }

      applyConfigEnvVars(cfg, deps.env);

      const enabled = shouldEnableShellEnvFallback(deps.env) || cfg.env?.shellEnv?.enabled === true;
      if (enabled && !shouldDeferShellEnvFallback(deps.env)) {
        loadShellEnvFallback({
          enabled: true,
          env: deps.env,
          expectedKeys: SHELL_ENV_EXPECTED_KEYS,
          logger: deps.logger,
          timeoutMs: cfg.env?.shellEnv?.timeoutMs ?? resolveShellEnvFallbackTimeoutMs(deps.env),
        });
      }

      const pendingSecret = AUTO_OWNER_DISPLAY_SECRET_BY_PATH.get(configPath);
      const ownerDisplaySecretResolution = ensureOwnerDisplaySecret(
        cfg,
        () => pendingSecret ?? crypto.randomBytes(32).toString("hex"),
      );
      const cfgWithOwnerDisplaySecret = ownerDisplaySecretResolution.config;
      registerConfigSourceLineage(
        sourceIdentity,
        parsed,
        resolvedConfig,
        validated.config,
        composedConfig,
        cfg,
        cfgWithOwnerDisplaySecret,
      );
      if (ownerDisplaySecretResolution.generatedSecret) {
        AUTO_OWNER_DISPLAY_SECRET_BY_PATH.set(configPath, ownerDisplaySecretResolution.generatedSecret);
        if (!AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.has(configPath)) {
          // Kept, not discarded: `writeConfigFile` goes on writing into the
          // state directory after the config file itself is visible -- the
          // `.bak` rotation and the `logs/config-audit.jsonl` append both land
          // afterwards -- so "the secret is on disk" is not "the writer has
          // finished". Anything that tears the state directory down has to be
          // able to wait for this.
          const persisted: Promise<void> = writeConfigFile(cfgWithOwnerDisplaySecret, {
            expectedConfigPath: configPath,
            writerLabel: "config/auto-owner-display-secret",
          })
            .then(() => {
              AUTO_OWNER_DISPLAY_SECRET_BY_PATH.delete(configPath);
              AUTO_OWNER_DISPLAY_SECRET_PERSIST_WARNED.delete(configPath);
            })
            .catch((err) => {
              if (!AUTO_OWNER_DISPLAY_SECRET_PERSIST_WARNED.has(configPath)) {
                AUTO_OWNER_DISPLAY_SECRET_PERSIST_WARNED.add(configPath);
                deps.logger.warn(
                  `Failed to persist auto-generated commands.ownerDisplaySecret at ${configPath}: ${String(err)}`,
                );
              }
            })
            .finally(() => {
              if (AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.get(configPath) === persisted) {
                AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.delete(configPath);
              }
            });
          AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.set(configPath, persisted);
        }
      } else {
        AUTO_OWNER_DISPLAY_SECRET_BY_PATH.delete(configPath);
        AUTO_OWNER_DISPLAY_SECRET_PERSIST_WARNED.delete(configPath);
      }

      // Clear the per-process recovery latch so a later corruption (e.g. a
      // hot-reload of a freshly-written-but-broken config) can recover again.
      // Safe to call when recovery never fired this process — it's a no-op.
      clearConfigRecoveryAttempted();
      const finalConfig = applyConfigOverrides(cfgWithOwnerDisplaySecret);
      registerConfigSourceLineage(sourceIdentity, finalConfig);
      return finalConfig;
    } catch (err) {
      if (err instanceof DuplicateAgentDirError) {
        deps.logger.error(err.message);
        throw err;
      }
      const error = err as { code?: string };
      if (error?.code === "INVALID_CONFIG") {
        // Fail closed so invalid configs cannot silently fall back to permissive defaults.
        throw err;
      }
      deps.logger.error(`Failed to read config at ${configPath}`, err);
      throw err;
    }
  }

  async function readConfigFileSnapshotInternal(options?: {
    bypassCache?: boolean;
    allowRecovery?: boolean;
    configWriteLease?: ConfigWriteLease;
  }): Promise<ReadConfigFileSnapshotInternalResult> {
    maybeLoadDotEnvForConfig(deps.env);
    // Stat-validated snapshot cache (see configSnapshotCache). An unchanged config
    // file (same path+mtime+size) skips the whole read+parse+validate pipeline.
    // Disabled for test fakes without statSync and via PLAYER_ONE_DISABLE_CONFIG_CACHE.
    const snapshotCacheEnabled =
      !options?.bypassCache &&
      !deps.env.PLAYER_ONE_DISABLE_CONFIG_CACHE?.trim() &&
      typeof deps.fs.statSync === "function";
    let statForCache: { mtimeMs: number; size: number } | null = null;
    let agentsFingerprintForCache: string | null = null;
    if (snapshotCacheEnabled) {
      try {
        const st = deps.fs.statSync(configPath);
        statForCache = { mtimeMs: st.mtimeMs, size: st.size };
        agentsFingerprintForCache = agentsDirFingerprint(
          deps.env,
          deps.fs.statSync as (p: string) => { mtimeMs: number; size: number },
        );
        const cached = configSnapshotCache;
        if (
          cached &&
          cached.configPath === configPath &&
          cached.mtimeMs === st.mtimeMs &&
          cached.size === st.size &&
          cached.agentsFingerprint === agentsFingerprintForCache
        ) {
          const clone = cloneSnapshotResult(cached.result);
          if (clone) {
            return registerSnapshotSourceLineage(clone);
          }
        }
      } catch {
        // stat failed (missing/racy) -> fall through to the normal read path.
        statForCache = null;
      }
    }
    const exists = deps.fs.existsSync(configPath);
    if (!exists) {
      const hash = hashConfigRaw(null);
      const config = applyTalkConfigNormalization(
        applyModelDefaults(
          applyCompactionDefaults(
            applySentryDefaults(applyAgentDefaults(applySessionDefaults(applyMessageDefaults({})))),
          ),
        ),
      );
      const legacyIssues: LegacyConfigIssue[] = [];
      return registerSnapshotSourceLineage({
        snapshot: {
          path: configPath,
          exists: false,
          raw: null,
          parsed: {},
          resolved: {},
          valid: true,
          config,
          hash,
          issues: [],
          warnings: [],
          legacyIssues,
        },
        sourceIdentity: createConfigSourceIdentity({
          configPath,
          exists: false,
          raw: null,
          deps,
        }),
      });
    }

    let rawForIdentity: string | null = null;
    const includeIdentities: ConfigIncludeIdentityCollector = new Map();
    try {
      const raw = deps.fs.readFileSync(configPath, "utf-8");
      rawForIdentity = raw;
      const hash = hashConfigRaw(raw);
      const parsedRes = parseConfigJson5(raw, deps.json5);
      if (!parsedRes.ok) {
        if (options?.allowRecovery === true && !configRecoveryAttempted && isConfigRecoveryEnabled(deps.env)) {
          configRecoveryAttempted = true;
          const reason = `parse: ${parsedRes.error}`;
          const recovery = recoverConfigFromBackupRing(
            canonicalizeConfigPathSync(configPath, deps.fs),
            reason,
            {
              fs: deps.fs,
              json5: deps.json5,
            },
            {
              expectedSource: { exists: true, raw },
              assertOwned: () => {
                if (!options.configWriteLease) {
                  throw new Error("config recovery requires an active config write lease");
                }
                assertConfigWriteLeaseForPath(options.configWriteLease, configPath);
              },
            },
          );
          if (recovery) {
            deps.logger.warn(
              `Config recovery: ${reason}; restored from ${path.basename(recovery.restoredFrom)} ` +
                `(${recovery.brokenBytes} -> ${recovery.restoredBytes} bytes; broken kept at ${recovery.brokenPath})`,
            );
            return readConfigFileSnapshotInternal(options);
          }
        }
        return {
          snapshot: {
            path: configPath,
            exists: true,
            raw,
            parsed: {},
            resolved: {},
            valid: false,
            config: {},
            hash,
            issues: [{ path: "", message: `JSON5 parse failed: ${parsedRes.error}` }],
            warnings: [],
            legacyIssues: [],
          },
          sourceIdentity: createConfigSourceIdentity({
            configPath,
            exists: true,
            raw,
            deps,
          }),
        };
      }

      // Resolve $include directives
      let resolved: unknown;
      try {
        resolved = resolveConfigIncludesForRead(parsedRes.parsed, configPath, deps, includeIdentities);
      } catch (err) {
        const message = err instanceof ConfigIncludeError ? err.message : `Include resolution failed: ${String(err)}`;
        return {
          snapshot: {
            path: configPath,
            exists: true,
            raw,
            parsed: parsedRes.parsed,
            resolved: coerceConfig(parsedRes.parsed),
            valid: false,
            config: coerceConfig(parsedRes.parsed),
            hash,
            issues: [{ path: "", message }],
            warnings: [],
            legacyIssues: [],
          },
          sourceIdentity: createConfigSourceIdentity({
            configPath,
            exists: true,
            raw,
            includes: includeIdentities,
            deps,
          }),
        };
      }

      const readResolution = resolveConfigForRead(resolved, deps.env);

      // Convert missing env var references to config warnings instead of fatal errors.
      // This allows the runtime to start in degraded mode when non-critical config
      // sections reference unset env vars (e.g. optional provider API keys).
      const envVarWarnings = readResolution.envWarnings.map((w) => ({
        path: w.configPath,
        message: `Missing env var "${w.varName}" — feature using this value will be unavailable`,
      }));

      const resolvedConfigRaw = readResolution.resolvedConfigRaw;
      // Detect legacy keys on resolved config, but only mark source-literal legacy
      // entries (for auto-migration) when they are present in the parsed source.
      const legacyIssues = findLegacyConfigIssues(resolvedConfigRaw, parsedRes.parsed);

      const validated = validateConfigObjectWithPlugins(resolvedConfigRaw);
      if (!validated.ok) {
        if (options?.allowRecovery === true && !configRecoveryAttempted && isConfigRecoveryEnabled(deps.env)) {
          configRecoveryAttempted = true;
          const firstIssue = validated.issues[0];
          const reason = firstIssue
            ? `schema-invalid: ${firstIssue.path || "<root>"}: ${firstIssue.message}`
            : "schema-invalid";
          const recovery = recoverConfigFromBackupRing(
            canonicalizeConfigPathSync(configPath, deps.fs),
            reason,
            {
              fs: deps.fs,
              json5: deps.json5,
            },
            {
              validateCandidate: candidateValidatesCleanly,
              expectedSource: { exists: true, raw },
              assertOwned: () => {
                if (!options.configWriteLease) {
                  throw new Error("config recovery requires an active config write lease");
                }
                assertConfigWriteLeaseForPath(options.configWriteLease, configPath);
              },
            },
          );
          if (recovery) {
            deps.logger.warn(
              `Config recovery: ${reason}; restored from ${path.basename(recovery.restoredFrom)} ` +
                `(${recovery.brokenBytes} -> ${recovery.restoredBytes} bytes; broken kept at ${recovery.brokenPath})`,
            );
            return readConfigFileSnapshotInternal(options);
          }
        }
        return {
          snapshot: {
            path: configPath,
            exists: true,
            raw,
            parsed: parsedRes.parsed,
            resolved: coerceConfig(resolvedConfigRaw),
            valid: false,
            config: coerceConfig(resolvedConfigRaw),
            hash,
            issues: validated.issues,
            warnings: [...validated.warnings, ...envVarWarnings],
            legacyIssues,
          },
          sourceIdentity: createConfigSourceIdentity({
            configPath,
            exists: true,
            raw,
            includes: includeIdentities,
            deps,
          }),
        };
      }

      warnIfConfigFromFuture(validated.config, deps.logger);
      const snapshotConfig = finalizeSnapshotConfig(validated.config);
      // Clear the per-process recovery latch — same rationale as in loadConfig:
      // a later corruption (hot-reload, mid-process file replace) can recover
      // again rather than being permanently locked out.
      clearConfigRecoveryAttempted();
      const result: ReadConfigFileSnapshotInternalResult = {
        snapshot: {
          path: configPath,
          exists: true,
          raw,
          parsed: parsedRes.parsed,
          // Use resolvedConfigRaw (after $include and ${ENV} substitution but BEFORE runtime defaults)
          // for config set/unset operations (issue #6070)
          resolved: coerceConfig(resolvedConfigRaw),
          valid: true,
          config: snapshotConfig,
          hash,
          issues: [],
          warnings: [...validated.warnings, ...envVarWarnings],
          legacyIssues,
        },
        sourceIdentity: createConfigSourceIdentity({
          configPath,
          exists: true,
          raw,
          includes: includeIdentities,
          deps,
        }),
        envSnapshotForRestore: readResolution.envSnapshotForRestore,
      };
      // Memoise only the VALID result, keyed by the stat taken before the read.
      if (snapshotCacheEnabled && statForCache) {
        const stored = cloneSnapshotResult(result);
        if (stored) {
          configSnapshotCache = {
            configPath,
            mtimeMs: statForCache.mtimeMs,
            size: statForCache.size,
            agentsFingerprint: agentsFingerprintForCache,
            result: stored,
          };
        }
      }
      return registerSnapshotSourceLineage(result);
    } catch (err) {
      if (err instanceof ConfigRecoveryConflictError) {
        throw err;
      }
      const nodeErr = err as NodeJS.ErrnoException;
      let message: string;
      if (nodeErr?.code === "EACCES") {
        // Permission denied — common in Docker/container deployments where the
        // config file is owned by root but the runtime runs as a non-root user.
        const uid = process.getuid?.();
        const uidHint = typeof uid === "number" ? String(uid) : "$(id -u)";
        message = [
          `read failed: ${String(err)}`,
          ``,
          `Config file is not readable by the current process. If running in a container`,
          `or 1-click deployment, fix ownership with:`,
          `  chown ${uidHint} "${configPath}"`,
          `Then restart the gateway.`,
        ].join("\n");
        deps.logger.error(message);
      } else {
        message = `read failed: ${String(err)}`;
      }
      return {
        snapshot: {
          path: configPath,
          exists: true,
          raw: null,
          parsed: {},
          resolved: {},
          valid: false,
          config: {},
          hash: hashConfigRaw(null),
          issues: [{ path: "", message }],
          warnings: [],
          legacyIssues: [],
        },
        sourceIdentity: createConfigSourceIdentity({
          configPath,
          exists: true,
          raw: rawForIdentity,
          includes: includeIdentities,
          deps,
        }),
      };
    }
  }

  async function readConfigFileSnapshot(): Promise<ConfigFileSnapshot> {
    const result = await readConfigFileSnapshotInternal();
    return result.snapshot;
  }

  async function readConfigFileSnapshotForWrite(
    options: ReadConfigFileSnapshotForWriteOptions = {},
  ): Promise<ReadConfigFileSnapshotForWriteResult> {
    // A write baseline must hash the exact bytes. The mtime+size cache is only
    // a performance cache and cannot detect same-size/same-mtime raw edits.
    const result = await readConfigFileSnapshotInternal({
      bypassCache: true,
      allowRecovery: false,
    });
    // A write baseline composes (#663). In files-only mode 1p.json holds
    // no agents.list, so an uncomposed baseline shows a writer NO agents: its
    // existence checks answer wrong and any list it builds names only the ids
    // it invented, which is how a nine-key registration on mai became a
    // two-key stub. `mutateConfigFile` already read raw and composed by hand
    // for exactly this reason; doing it here means every writer gets the same
    // truth rather than the one helper that remembered to ask for it.
    return {
      snapshot: composeSnapshotAgentsList(result.snapshot),
      writeOptions: {
        envSnapshotForRestore: result.envSnapshotForRestore,
        expectedConfigPath: configPath,
        expectedConfigSource: result.sourceIdentity,
        ...(options.writerLabel ? { writerLabel: options.writerLabel } : {}),
      },
    };
  }

  /**
   * Merge the per-agent files into a snapshot's `config`, leaving `raw`,
   * `parsed` and `resolved` alone: those are the SOURCE views that `config
   * set`/`unset`, env-ref restoration and the root byte comparison all read,
   * and they must keep mirroring the file on disk.
   *
   * Used by the boot read and by the write baseline. Not by the plain
   * `readConfigFileSnapshot`, which is served from the stat-validated snapshot
   * cache: that cache keys on the agents DIRECTORY's mtime, which moves when an
   * agent is added or removed but not when an existing `agent.json` is edited
   * in place, so a composed entry could be cached stale. The write baseline
   * bypasses the cache (R19), so it has no such window.
   */
  function composeSnapshotAgentsList(snapshot: ConfigFileSnapshot): ConfigFileSnapshot {
    if (!snapshot.valid) {
      return snapshot;
    }
    const composed = composeAgentsListFromFiles(snapshot.config, {
      env: deps.env,
      logger: deps.logger,
    });
    if (composed === snapshot.config) {
      return snapshot;
    }
    const finalized = finalizeSnapshotConfig(composed);
    const sourceIdentity = resolveConfigWriteBaseline({
      canonicalPath: canonicalizeConfigPathSync(configPath, deps.fs),
      candidate: snapshot.config,
    });
    if (sourceIdentity) {
      registerConfigSourceLineage(sourceIdentity, finalized);
    }
    return { ...snapshot, config: finalized };
  }

  // Boot-only read: if the on-disk config is schema-invalid, try to sanitize it
  // (strip the offending paths) so the runtime can start degraded instead of
  // crash-looping. Returns a normal valid snapshot with `sanitized: true` +
  // `droppedPaths` set, or the unchanged invalid snapshot when it cannot be
  // salvaged (the caller then fails fatally, as before). The strict read paths
  // -- including write validation -- never call this, so bad writes are still
  // rejected.
  async function readGatewayBootConfigSnapshot(): Promise<ConfigFileSnapshot> {
    let snapshot = await readConfigFileSnapshot();
    // A config whose only fault is a legacy entry is not broken: the boot's
    // legacy migration (gateway/server.impl.ts) rewrites it in place, and the
    // boot read that follows it recovers anything still invalid. Recovering
    // here would swap the whole file for an older backup and lose what was
    // written since (an Anthropic sign-in's registration, so no model; seen on
    // a 4.0.25 tenant whose config held the retired `skills.entries.sag`). A
    // config the migration cannot make valid is broken as well, and recovers.
    const migratesCleanly =
      pendingLegacyConfigMigration({
        parsed: snapshot.parsed,
        resolved: snapshot.resolved,
        legacyIssues: snapshot.legacyIssues,
        env: deps.env,
      }) !== null;
    if (!snapshot.valid && snapshot.exists && !migratesCleanly && isConfigRecoveryEnabled(deps.env)) {
      try {
        snapshot = await withConfigWriteLease(
          {
            configPath,
            label: "config-boot-recovery",
          },
          async (lease) =>
            (
              await readConfigFileSnapshotInternal({
                bypassCache: true,
                allowRecovery: true,
                configWriteLease: lease,
              })
            ).snapshot,
        );
      } catch (error) {
        if (!(error instanceof ConfigRecoveryConflictError)) {
          throw error;
        }
        // A raw editor which does not honor the shared lease repaired or
        // replaced the file while recovery was being prepared. Recovery must
        // not clobber it, and startup should judge the new bytes rather than
        // fail on the stale invalid snapshot which triggered recovery.
        snapshot = (
          await readConfigFileSnapshotInternal({
            bypassCache: true,
            allowRecovery: false,
          })
        ).snapshot;
      }
    }
    if (snapshot.valid || !snapshot.exists) {
      return composeSnapshotAgentsList(snapshot);
    }
    if (isBootConfigSanitizeDisabled(deps.env)) {
      return snapshot;
    }
    const sanitized = sanitizeConfigForBoot(snapshot.resolved);
    if (!sanitized) {
      return snapshot;
    }
    return composeSnapshotAgentsList({
      ...snapshot,
      valid: true,
      config: finalizeSnapshotConfig(sanitized.config),
      issues: [],
      sanitized: true,
      droppedPaths: sanitized.droppedPaths,
    });
  }

  function readConfigSourceIdentityNow(): ConfigSourceIdentity {
    if (!deps.fs.existsSync(configPath)) {
      return createConfigSourceIdentity({
        configPath,
        exists: false,
        raw: null,
        deps,
      });
    }
    const raw = deps.fs.readFileSync(configPath, "utf-8");
    const includes: ConfigIncludeIdentityCollector = new Map();
    const parsed = parseConfigJson5(raw, deps.json5);
    if (parsed.ok) {
      try {
        resolveConfigIncludesForRead(parsed.parsed, configPath, deps, includes);
      } catch {
        // The partial guarded read graph plus the exact root hash still differs
        // from the valid baseline when an include disappears or becomes invalid.
      }
    }
    return createConfigSourceIdentity({
      configPath,
      exists: true,
      raw,
      includes,
      deps,
    });
  }

  async function writeRawConfigStructuralTransaction<T>(options: RawConfigStructuralTransactionOptions<T>): Promise<T> {
    const persistedState: { commit: ConfigWriteCommitResult | null } = { commit: null };
    let snapshotCacheClearedOnCommit = false;
    try {
      return await withConfigWriteLease(
        {
          configPath,
          label: options.label,
          lease: options.configWriteLease,
        },
        async (lease) => {
          const canonicalPath = canonicalizeConfigPathSync(configPath, deps.fs);
          const writePath = canonicalPath;
          const currentRead = await readConfigFileSnapshotInternal({
            bypassCache: true,
            allowRecovery: false,
          });
          const { snapshot } = currentRead;
          if (!snapshot.exists || typeof snapshot.raw !== "string") {
            throw new ConfigWriteConflictError(
              "Config structural migration requires an existing config; reload and retry.",
            );
          }
          // Not "must be valid" but "must be one the runtime agreed to boot on".
          //
          // A tenant crossing up from the 0.3.171 / 0.3.176 fleet floor boots on
          // a config the newer schema rejects; the runtime sanitises it in
          // memory and repairs it on disk LATER in the same boot, so demanding
          // validity here deferred the migration to "next boot" for ever.
          let preexistingIssues: readonly ConfigValidationIssue[] = [];
          let pendingLegacy = false;
          if (!snapshot.valid) {
            // The runtime already owns a definition of "invalid but safe to run
            // on" -- the boot sanitizer -- so reuse it rather than invent a
            // second one. It salvages a config that merely drifted out of schema
            // and refuses one it could not READ: a JSON5 parse failure, or an
            // $include the security guards rejected. That distinction matters
            // doubly here, because a config whose include graph did not resolve
            // also leaves the source identity WITHOUT its include entries, and
            // this transaction's backup-path and unchanged-source guards are
            // built on exactly those entries. Running blind there would let a
            // migration delete a file the config graph still points at.
            if (!sanitizeConfigForBoot(snapshot.resolved)) {
              const issue = snapshot.issues[0];
              throw new Error(
                "Config structural migration cannot read this config: " +
                  (issue
                    ? `${issue.path || "<root>"}: ${issue.message}`
                    : "the snapshot is invalid and could not be salvaged") +
                  ". The migration runs only on a config the runtime itself can boot on, " +
                  "so this will not clear until the config is repaired.",
              );
            }
            preexistingIssues = snapshot.issues;
            pendingLegacy =
              pendingLegacyConfigMigration({
                parsed: snapshot.parsed,
                resolved: snapshot.resolved,
                legacyIssues: snapshot.legacyIssues,
                env: deps.env,
              }) !== null;
            if (!pendingLegacy) {
              deps.logger.warn(
                `Config structural migration "${options.label}" is running on a config that already fails validation ` +
                  `(${preexistingIssues.length} pre-existing issue(s), first: ` +
                  `${preexistingIssues[0]?.path || "<root>"}: ${preexistingIssues[0]?.message ?? "invalid"}). ` +
                  "The migration preserves the offending keys verbatim and refuses any issue of its own making.",
              );
            }
          }
          const expectedIdentity = currentRead.sourceIdentity;
          const plan = await options.mutate(snapshot, { sourceIdentity: expectedIdentity });
          if (!plan || typeof plan.raw !== "string") {
            throw new Error("Config structural transaction did not return a raw document.");
          }

          const parsedCandidate = parseConfigJson5(plan.raw, deps.json5);
          if (!parsedCandidate.ok) {
            throw new Error(`Config structural transaction produced invalid JSON5: ${parsedCandidate.error}`);
          }
          if (
            typeof parsedCandidate.parsed !== "object" ||
            parsedCandidate.parsed === null ||
            Array.isArray(parsedCandidate.parsed)
          ) {
            throw new Error("Config structural transaction must produce an object root.");
          }
          const candidateIncludeIdentities: ConfigIncludeIdentityCollector = new Map();
          const candidateEnv = { ...deps.env };
          const candidateSource = resolveConfigIncludesForRead(
            parsedCandidate.parsed,
            configPath,
            { ...deps, env: candidateEnv },
            candidateIncludeIdentities,
          );
          const candidateReadResolution = resolveConfigForRead(candidateSource, candidateEnv);
          const candidateValidated = validateConfigObjectWithPlugins(candidateReadResolution.resolvedConfigRaw, {
            env: candidateEnv,
          });
          if (!candidateValidated.ok) {
            assertStructuralMigrationIntroducedNoIssue(candidateValidated.issues, preexistingIssues, "config root");
            if (pendingLegacy) {
              // Refused legacy rules return before Zod runs, so validate the
              // migrated candidate too to ensure no schema issue was introduced.
              const migratedCandidate = applyLegacyMigrations(candidateReadResolution.resolvedConfigRaw).next;
              if (migratedCandidate) {
                const migratedValidated = validateConfigObjectWithPlugins(migratedCandidate, { env: candidateEnv });
                if (!migratedValidated.ok) {
                  assertStructuralMigrationIntroducedNoIssue(migratedValidated.issues, [], "config root");
                }
              }
            }
          }
          if (candidateValidated.warnings.length > 0) {
            deps.logger.warn(formatConfigWarningsLine(candidateValidated.warnings));
          }
          // The coerced fallbacks mirror what the snapshot reader itself returns
          // for an invalid config, so a migration allowed through above works on
          // the same shape the rest of boot is already working on.
          const candidateSourceConfig = candidateValidated.ok
            ? finalizeSnapshotConfig(candidateValidated.config)
            : coerceConfig(candidateReadResolution.resolvedConfigRaw);
          const agentCandidateInput = plan.agentConfig ?? candidateSourceConfig;
          const agentCandidateValidated = validateConfigObjectWithPlugins(agentCandidateInput, {
            env: candidateEnv,
          });
          if (!agentCandidateValidated.ok) {
            assertStructuralMigrationIntroducedNoIssue(
              agentCandidateValidated.issues,
              preexistingIssues,
              "agent roster",
            );
            if (pendingLegacy) {
              const migratedAgentCandidate = applyLegacyMigrations(agentCandidateInput).next;
              if (migratedAgentCandidate) {
                const migratedValidated = validateConfigObjectWithPlugins(migratedAgentCandidate, {
                  env: candidateEnv,
                });
                if (!migratedValidated.ok) {
                  assertStructuralMigrationIntroducedNoIssue(migratedValidated.issues, [], "agent roster");
                }
              }
            }
          }
          const agentCandidate = agentCandidateValidated.ok
            ? agentCandidateValidated.config
            : coerceConfig(agentCandidateInput);
          const duplicateAgentDirs = findDuplicateAgentDirs(agentCandidate, {
            env: deps.env,
            homedir: deps.homedir,
          });
          if (duplicateAgentDirs.length > 0) {
            throw new DuplicateAgentDirError(duplicateAgentDirs);
          }

          const rootChanged = plan.raw !== snapshot.raw;
          if (plan.postCommitArtifact && !rootChanged) {
            throw new Error("A post-commit migration artifact requires a root config change.");
          }
          const candidateRootIdentity = createConfigSourceIdentity({
            configPath,
            exists: true,
            raw: plan.raw,
            includes: candidateIncludeIdentities,
            deps,
          });
          const preStageIdentity = readConfigSourceIdentityNow();
          assertConfigSourceUnchanged({
            expected: expectedIdentity,
            actual: preStageIdentity,
            phase: "structural migration preparation",
          });

          const dir = path.dirname(writePath);
          if (rootChanged) {
            await deps.fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
            await tightenStateDirPermissionsIfNeeded({
              configPath: writePath,
              env: deps.env,
              homedir: deps.homedir,
              fsModule: deps.fs,
            });
          }

          let artifactPrepared = false;
          if (plan.postCommitArtifact) {
            await prepareRawConfigPostCommitArtifact({
              artifact: plan.postCommitArtifact,
              configPath: writePath,
              protectedSources: [expectedIdentity, candidateRootIdentity],
              deps,
            });
            artifactPrepared = true;
          }

          let stagedAgentFiles: ReturnType<typeof stageAgentEntryFileChanges> | null = null;
          let rootPersisted = false;
          let stageCommitted = false;
          const tmp = rootChanged
            ? path.join(dir, `${path.basename(writePath)}.${process.pid}.${crypto.randomUUID()}.tmp`)
            : null;
          try {
            const immediatelyBeforeStage = readConfigSourceIdentityNow();
            assertConfigSourceUnchanged({
              expected: expectedIdentity,
              actual: immediatelyBeforeStage,
              phase: "structural migration staging",
            });
            stagedAgentFiles = stageAgentEntryFileChanges({
              configPath,
              lease,
              candidateConfig: agentCandidate,
              // The structural migration is the one writer that holds whole
              // entries without holding the whole roster: it materialises the
              // legacy `agents.list` array, which may name fewer agents than
              // are already file-backed, and then verifies each file
              // deep-equals what it wrote (`requiredAgentFileEntries` below).
              // Patching instead of replacing would leave a stale key behind
              // and fail that check, refusing a migration that is correct.
              authoritativeAgentIds: canonicalAgentEntryIds(agentCandidate),
              expectedSource: {
                mode: immediatelyBeforeStage.agentFilesMode,
                hash: immediatelyBeforeStage.agentFilesHash,
                hasConfigSources: immediatelyBeforeStage.agentFilesPresent,
              },
              env: deps.env,
              fsModule: deps.fs,
            });

            if (plan.requiredAgentFileEntries) {
              const listed = listAgentEntryFiles(deps.env, deps.fs);
              if (listed.issues.length > 0) {
                throw new Error(`Agent file verification failed: ${listed.issues.join("; ")}`);
              }
              const byId = new Map(listed.entries.map((entry) => [normalizeAgentId(entry.id), entry] as const));
              for (const required of plan.requiredAgentFileEntries) {
                const id = normalizeAgentId(required.id);
                if (id !== required.id || !isDeepStrictEqual(byId.get(id), required)) {
                  throw new Error(
                    `Agent file verification failed for "${required.id}"; keeping agents.list in the root config.`,
                  );
                }
              }
            }

            const afterStageIdentity = readConfigSourceIdentityNow();
            assertNonAgentConfigSourcesUnchanged({
              expected: immediatelyBeforeStage,
              actual: afterStageIdentity,
              phase: "structural migration agent staging",
            });
            const committedIdentity: ConfigSourceIdentity = {
              ...candidateRootIdentity,
              canonicalPath,
              agentFilesMode: afterStageIdentity.agentFilesMode,
              agentFilesPresent: afterStageIdentity.agentFilesPresent,
              agentFilesHash: afterStageIdentity.agentFilesHash,
            };

            if (tmp) {
              await deps.fs.promises.writeFile(tmp, plan.raw, {
                encoding: "utf-8",
                mode: 0o600,
              });
              await syncConfigFilePath(tmp, deps.fs.promises);
              const candidateIncludesNow: ConfigIncludeIdentityCollector = new Map();
              resolveConfigIncludesForRead(parsedCandidate.parsed, configPath, deps, candidateIncludesNow);
              const candidateIdentityNow: ConfigSourceIdentity = {
                ...createConfigSourceIdentity({
                  configPath,
                  exists: true,
                  raw: plan.raw,
                  includes: candidateIncludesNow,
                  deps,
                }),
                canonicalPath,
                agentFilesMode: afterStageIdentity.agentFilesMode,
                agentFilesPresent: afterStageIdentity.agentFilesPresent,
                agentFilesHash: afterStageIdentity.agentFilesHash,
              };
              assertConfigSourceUnchanged({
                expected: committedIdentity,
                actual: candidateIdentityNow,
                phase: "structural migration candidate include validation",
              });
              assertConfigSourceUnchanged({
                expected: afterStageIdentity,
                actual: readConfigSourceIdentityNow(),
                phase: "structural migration atomic replace",
              });
              assertConfigWriteLeaseForPath(lease, configPath);
              let renamed = false;
              try {
                // A hard link to the replaced config is emptied (#95).
                await replaceByRename(
                  tmp,
                  writePath,
                  (from, to) => deps.fs.promises.rename(from, to),
                  (from, to) => deps.fs.renameSync(from, to),
                );
                renamed = true;
              } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== "EPERM" && code !== "EEXIST") {
                  throw error;
                }
                assertConfigWriteLeaseForPath(lease, configPath);
                await deps.fs.promises.copyFile(tmp, writePath);
                rootPersisted = true;
                persistedState.commit = {
                  sourceIdentity: committedIdentity,
                  sourceConfig: candidateSourceConfig,
                };
                await syncConfigFilePath(writePath, deps.fs.promises);
                await deps.fs.promises.chmod(writePath, 0o600).catch(() => undefined);
                await deps.fs.promises.unlink(tmp).catch(() => undefined);
                await syncConfigDirectory(path.dirname(writePath), deps.fs.promises);
              }
              if (renamed) {
                rootPersisted = true;
                persistedState.commit = {
                  sourceIdentity: committedIdentity,
                  sourceConfig: candidateSourceConfig,
                };
                await syncConfigDirectory(path.dirname(writePath), deps.fs.promises);
              }
            } else {
              assertConfigSourceUnchanged({
                expected: afterStageIdentity,
                actual: readConfigSourceIdentityNow(),
                phase: "structural migration commit",
              });
              assertConfigWriteLeaseForPath(lease, configPath);
            }

            clearConfigCache();
            clearConfigSnapshotCache();
            snapshotCacheClearedOnCommit = true;
            registerConfigSourceLineage(
              committedIdentity,
              parsedCandidate.parsed,
              candidateReadResolution.resolvedConfigRaw,
              candidateSourceConfig,
              agentCandidate,
            );
            stagedAgentFiles.commit();
            stageCommitted = true;
            if (deps.fs === fs) {
              // What was just committed, includes resolved and checked before the commit: never a reread, which can fail.
              const committed = composeAgentsListFromFiles(candidateSource as PlayerOneConfig, { env: deps.env });
              notifyConfigCommitted(configPath, committed as Record<string, unknown>, { seedWhenCold: true });
            }
            if (!persistedState.commit && stagedAgentFiles.changed) {
              persistedState.commit = {
                sourceIdentity: committedIdentity,
                sourceConfig: candidateSourceConfig,
              };
            }
            if (plan.postCommitArtifact) {
              await publishRawConfigPostCommitArtifact({
                artifact: plan.postCommitArtifact,
                configPath: writePath,
                protectedSources: [expectedIdentity, candidateRootIdentity],
                deps,
              });
              artifactPrepared = false;
            }
            if (rootPersisted || stagedAgentFiles.changed) {
              await maintainConfigBackupsFromRaw({
                configPath: writePath,
                previousRaw: snapshot.raw,
                deps,
              });
            }
            return plan.result;
          } catch (error) {
            if (tmp) {
              await deps.fs.promises.unlink(tmp).catch(() => undefined);
            }
            if (rootPersisted || stageCommitted) {
              stagedAgentFiles?.commit();
              clearConfigCache();
              if (!snapshotCacheClearedOnCommit) {
                clearConfigSnapshotCache();
                snapshotCacheClearedOnCommit = true;
              } else {
                configSnapshotCache = null;
              }
            } else {
              try {
                stagedAgentFiles?.rollback();
              } catch (rollbackError) {
                // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
                throw new AggregateError(
                  [error, rollbackError],
                  "config structural migration failed and staged agent files could not be restored",
                  { cause: rollbackError },
                );
              }
              if (artifactPrepared && plan.postCommitArtifact) {
                await cleanupRawConfigPostCommitArtifact({
                  artifact: plan.postCommitArtifact,
                  deps,
                });
                artifactPrepared = false;
              }
            }
            throw error;
          }
        },
      );
    } catch (error) {
      const persistedCommit = persistedState.commit;
      if (persistedCommit) {
        clearConfigCache();
        if (!snapshotCacheClearedOnCommit) {
          clearConfigSnapshotCache();
        } else {
          configSnapshotCache = null;
        }
        registerConfigSourceLineage(persistedCommit.sourceIdentity, persistedCommit.sourceConfig);
        throw new ConfigPersistedWriteError(persistedCommit, error);
      }
      throw error;
    }
  }

  async function writeConfigFileWithCommit(
    cfg: PlayerOneConfig,
    options: ConfigWriteOptions = {},
  ): Promise<ConfigWriteCommitResult> {
    const persistedState: { commit: ConfigWriteCommitResult | null } = { commit: null };
    let snapshotCacheClearedOnCommit = false;
    try {
      return await withConfigWriteLease(
        {
          configPath,
          label: "config-io",
          lease: options.configWriteLease,
        },
        async (lease) => {
          const canonicalPath = canonicalizeConfigPathSync(configPath, deps.fs);
          // Existing symlink configs are locked and identified by their real
          // target. Persist to that same target so atomic replace never severs
          // the symlink or splits aliases into independent config files.
          const writePath = canonicalPath;
          const requestedBaseline = resolveConfigWriteBaseline({
            canonicalPath,
            candidate: cfg,
            explicit: options.expectedConfigSource,
          });
          const firstIdentity = readConfigSourceIdentityNow();
          const expectedIdentity = requestedBaseline ?? firstIdentity;
          if (
            !requestedBaseline &&
            (firstIdentity.exists || firstIdentity.agentFilesPresent || firstIdentity.includes.length > 0)
          ) {
            throw new ConfigWriteConflictError(
              "Config write candidate has no authoritative read baseline; reload the config and retry.",
            );
          }
          assertConfigSourceUnchanged({
            expected: expectedIdentity,
            actual: firstIdentity,
            phase: "write acquisition",
          });

          let persistCandidate: unknown = cfg;
          const currentRead = await readConfigFileSnapshotInternal({
            bypassCache: true,
            allowRecovery: false,
          });
          const { snapshot } = currentRead;
          assertConfigSourceUnchanged({
            expected: expectedIdentity,
            actual: currentRead.sourceIdentity,
            phase: "fresh config read",
          });
          let envRefMap: Map<string, string> | null = null;
          let changedPaths: Set<string> | null = null;
          if (snapshot.valid && snapshot.exists) {
            // Aimed at the names the file holds entries under, so an entry still
            // under an old name is changed whole, not half-written under its new
            // one (`aimPatchAtLegacyKeys`).
            const patch = aimPatchAtLegacyKeys(snapshot.resolved, createMergePatch(snapshot.config, cfg));
            persistCandidate = applyMergePatch(snapshot.resolved, patch);
            try {
              const resolvedIncludes = resolveConfigIncludes(snapshot.parsed, configPath, {
                readFile: (candidate) => deps.fs.readFileSync(candidate, "utf-8"),
                readFileWithGuards: ({ includePath, resolvedPath, rootRealDir }) =>
                  readConfigIncludeFileWithGuards({
                    includePath,
                    resolvedPath,
                    rootRealDir,
                    ioFs: deps.fs,
                  }),
                parseJson: (raw) => deps.json5.parse(raw),
              });
              const collected = new Map<string, string>();
              collectEnvRefPaths(resolvedIncludes, "", collected);
              if (collected.size > 0) {
                envRefMap = collected;
                changedPaths = new Set<string>();
                collectChangedPaths(snapshot.config, cfg, "", changedPaths);
              }
            } catch {
              envRefMap = null;
            }
          }

          const validated = validateConfigObjectRawWithPlugins(persistCandidate);
          if (!validated.ok) {
            const issue = validated.issues[0];
            const pathLabel = issue?.path ? issue.path : "<root>";
            const issueMessage = issue?.message ?? "invalid";
            throw new Error(formatConfigValidationFailure(pathLabel, issueMessage));
          }
          if (validated.warnings.length > 0) {
            deps.logger.warn(formatConfigWarningsLine(validated.warnings));
          }

          // Resolve-and-refuse (#715): a sandbox that cannot run must fail HERE,
          // at write time with a person reading the message, not inside every
          // model attempt for ever. This is the one choke point every config
          // write passes through -- config.patch, config.apply, site_admin,
          // agent files -- so the rule cannot be routed around.
          //
          // Scoped to what this write INTRODUCES, deliberately. The candidate is
          // the whole merged config, so a flat refusal would stop a tenant that
          // already holds a bad sandbox from writing ANY config change again --
          // wedging the admin surface of the instance least able to recover,
          // which is exactly the tenant #715 is about. Pre-existing state is
          // reported by the boot warning above instead.
          const introducedSandboxProblems = findIntroducedSandboxProblems({
            previous: snapshot.valid && snapshot.exists ? snapshot.config : undefined,
            next: validated.config,
          });
          if (introducedSandboxProblems.length > 0) {
            const first = introducedSandboxProblems[0];
            throw new Error(formatConfigValidationFailure(first.path, first.message));
          }
          // Two models answering to one alias: refused when this write adds
          // the clash, never for one the file already holds.
          const introducedAliasClash = findIntroducedModelAliasClashes({
            previous: snapshot.valid && snapshot.exists ? snapshot.config : undefined,
            next: validated.config,
          })[0];
          if (introducedAliasClash) {
            throw new Error(formatConfigValidationFailure(introducedAliasClash.path, introducedAliasClash.message));
          }

          // Restore ${VAR} env var references that were resolved during config loading.
          // Read the current file (pre-substitution) and restore any references whose
          // resolved values match the incoming config — so we don't overwrite
          // "${ANTHROPIC_API_KEY}" with "sk-ant-..." when the caller didn't change it.
          //
          // We use only the root file's parsed content (no $include resolution) to avoid
          // pulling values from included files into the root config on write-back.
          // Apply env restoration to validated.config (which has runtime defaults stripped
          // per issue #6070) rather than the raw caller input.
          // Persist the CANDIDATE, not the validator's output. Zod materialises
          // every schema-level `.default()` during parse, so `validated.config`
          // carries values the caller never set -- "Raw" here means "skip the
          // extra applyDefaults step", not "return what I gave you". Adopting it
          // wrote those defaults to disk, which is how configs accumulated
          // fields nobody chose and how a later change to a default stopped
          // reaching any config a runtime had written (#454).
          //
          // `persistCandidate` is built from `snapshot.resolved`, which is the
          // post-include, post-env, PRE-defaults document -- the same shape the
          // read path keeps separate for exactly this reason (#6070). Validation
          // stays where it belongs, gating the write above rather than supplying
          // its content.
          let cfgToWrite = persistCandidate as PlayerOneConfig;
          try {
            if (deps.fs.existsSync(configPath)) {
              const currentRaw = await deps.fs.promises.readFile(configPath, "utf-8");
              const parsedRes = parseConfigJson5(currentRaw, deps.json5);
              if (parsedRes.ok) {
                // Use env snapshot from when config was loaded (if available) to avoid
                // TOCTOU issues where env changes between load and write. Falls back to
                // live env if no snapshot exists (e.g., first write before any load).
                const envForRestore = options.envSnapshotForRestore ?? deps.env;
                cfgToWrite = restoreEnvVarRefs(cfgToWrite, parsedRes.parsed, envForRestore) as PlayerOneConfig;
              }
            }
          } catch {
            // If reading the current file fails, write cfg as-is (no env restoration)
          }

          const dir = path.dirname(writePath);
          const outputConfigBase =
            envRefMap && changedPaths
              ? (restoreEnvRefsFromMap(cfgToWrite, "", envRefMap, changedPaths) as PlayerOneConfig)
              : cfgToWrite;
          let outputConfig = outputConfigBase;
          if (options.unsetPaths?.length) {
            for (const unsetPath of options.unsetPaths) {
              if (!Array.isArray(unsetPath) || unsetPath.length === 0) {
                continue;
              }
              const unsetResult = unsetPathForWrite(outputConfig, unsetPath);
              if (unsetResult.changed) {
                outputConfig = unsetResult.next;
              }
            }
          }
          // Do NOT apply runtime defaults when writing — user config should only contain
          // explicitly set values. Runtime defaults are applied when loading (issue #6070).
          let stampedConfigWithAgents = stampConfigVersion(outputConfig, snapshot.resolved.meta?.lastTouchedAt);
          let stampedOutputConfig = stripAgentsListForDisk(stampedConfigWithAgents, deps.env);
          // A write carrying the redaction placeholder came from a redacted
          // snapshot (config.get), not from the real config. Persisting it
          // replaces live vault pointers with a string that resolves to
          // nothing, so repair it from what is already on disk -- and refuse
          // the write outright when there is nothing to repair from, because
          // the alternative is silently unreachable secrets.
          const secretRefGuard = restoreRedactedSecretRefs(stampedOutputConfig, snapshot.parsed);
          if (secretRefGuard.unrecoverable.length > 0) {
            throw new RedactedSecretRefWriteError(secretRefGuard.unrecoverable);
          }
          if (secretRefGuard.restored.length > 0) {
            deps.logger.warn(
              `Config write carried the redaction placeholder for ${secretRefGuard.restored.length} secret reference(s) ` +
                `(${secretRefGuard.restored.join(", ")}); kept the stored ids. ` +
                "The caller wrote back a redacted snapshot; it should patch the real config instead.",
            );
          }
          const diskValidated = validateConfigObjectRawWithPlugins(stampedOutputConfig);
          if (!diskValidated.ok) {
            const issue = diskValidated.issues[0];
            throw new Error(formatConfigValidationFailure(issue?.path || "<root>", issue?.message ?? "invalid"));
          }
          let json = JSON.stringify(stampedOutputConfig, null, 2).trimEnd().concat("\n");
          // A mutation whose canonical content is unchanged must not rewrite the
          // root document. `stampConfigVersion` always advances
          // meta.lastTouchedAt, so the raw comparison that
          // `writeRawConfigStructuralTransaction` uses (`plan.raw !==
          // snapshot.raw`) would never trip here. Re-serialise the candidate
          // carrying the DISK's stamp instead: if THAT is byte-identical to what
          // is on disk, the caller changed nothing at the root, so keep the
          // stamp it already has. `json` is then equal to `snapshot.raw`, which
          // makes `rootChanged` false and leaves every identity derived from
          // `json` -- committedRootIdentity, nextHash, the lineage -- describing
          // the document that is genuinely there.
          //
          // This is the files-only case: an agent create or delete writes
          // `agents/<id>/agent.json` and leaves the root document alone, and
          // before this it still rotated .bak and stamped a new revision on a
          // file whose content had not moved.
          if (snapshot.exists && typeof snapshot.raw === "string" && json !== snapshot.raw) {
            const diskMeta = (snapshot.parsed as PlayerOneConfig | null)?.meta;
            if (diskMeta) {
              const carryingDiskStamp = { ...outputConfig, meta: diskMeta } as PlayerOneConfig;
              const withDiskStamp = stripAgentsListForDisk(carryingDiskStamp, deps.env);
              const withDiskStampJson = JSON.stringify(withDiskStamp, null, 2).trimEnd().concat("\n");
              if (withDiskStampJson === snapshot.raw) {
                stampedConfigWithAgents = carryingDiskStamp;
                stampedOutputConfig = withDiskStamp;
                json = snapshot.raw;
              }
            }
          }
          const rootChanged = !snapshot.exists || json !== snapshot.raw;
          const standingBackupArtifact = createAgentsListStandingBackupArtifact({
            configPath: writePath,
            sourceRaw: snapshot.raw,
            sourceParsed: snapshot.parsed,
            committedRaw: json,
            committedParsed: stampedOutputConfig,
          });
          const nextIncludeIdentities: ConfigIncludeIdentityCollector = new Map();
          const outputSource = resolveConfigIncludesForRead(
            stampedOutputConfig,
            configPath,
            deps,
            nextIncludeIdentities,
          );
          const committedRootIdentity = createConfigSourceIdentity({
            configPath,
            exists: true,
            raw: json,
            includes: nextIncludeIdentities,
            deps,
          });
          const nextHash = hashConfigRaw(json);
          const previousHash = resolveConfigSnapshotHash(snapshot);
          const changedPathCount = changedPaths?.size;
          const previousBytes = typeof snapshot.raw === "string" ? Buffer.byteLength(snapshot.raw, "utf-8") : null;
          const nextBytes = Buffer.byteLength(json, "utf-8");
          const hasMetaBefore = hasConfigMeta(snapshot.parsed);
          const hasMetaAfter = hasConfigMeta(stampedOutputConfig);
          const gatewayModeBefore = resolveGatewayMode(snapshot.resolved);
          const gatewayModeAfter = resolveGatewayMode(stampedOutputConfig);
          const suspiciousReasons = resolveConfigWriteSuspiciousReasons({
            existsBefore: snapshot.exists,
            previousBytes,
            nextBytes,
            hasMetaBefore,
            gatewayModeBefore,
            gatewayModeAfter,
          });
          const logConfigOverwrite = () => {
            if (!snapshot.exists) {
              return;
            }
            const isVitest = deps.env.VITEST === "true";
            const shouldLogInVitest = deps.env.PLAYER_ONE_TEST_CONFIG_OVERWRITE_LOG === "1";
            if (isVitest && !shouldLogInVitest) {
              return;
            }
            const changeSummary = typeof changedPathCount === "number" ? `, changedPaths=${changedPathCount}` : "";
            // `writer=` is the whole point of this line for a boot: three
            // separate attempts to attribute an unexpected boot write went by
            // log adjacency and two of them named the wrong code.
            const writer = options.writerLabel ? `writer=${options.writerLabel}, ` : "writer=unlabelled, ";
            deps.logger.warn(
              `Config overwrite: ${configPath} (${writer}sha256 ${previousHash ?? "unknown"} -> ${nextHash}, backup=${writePath}.bak${changeSummary})`,
            );
          };
          const logConfigWriteAnomalies = () => {
            if (suspiciousReasons.length === 0) {
              return;
            }
            // Tests often write minimal configs (missing meta, etc); keep output quiet unless requested.
            const isVitest = deps.env.VITEST === "true";
            const shouldLogInVitest = deps.env.PLAYER_ONE_TEST_CONFIG_WRITE_ANOMALY_LOG === "1";
            if (isVitest && !shouldLogInVitest) {
              return;
            }
            deps.logger.warn(`Config write anomaly: ${configPath} (${suspiciousReasons.join(", ")})`);
          };
          // Filled in by the agent-file stage below, before any audit record or
          // log line is emitted. Declared out here so both see the same list.
          let agentFileMutations: AgentFileMutationRecord[] = [];
          const logAgentFileMutations = () => {
            if (agentFileMutations.length === 0) {
              return;
            }
            // Same suppression as `Config overwrite:` -- config tests create and
            // delete agents constantly and the line is for a live journal.
            const isVitest = deps.env.VITEST === "true";
            if (isVitest && deps.env.PLAYER_ONE_TEST_CONFIG_OVERWRITE_LOG !== "1") {
              return;
            }
            const writer = options.writerLabel ? `writer=${options.writerLabel}` : "writer=unlabelled";
            for (const record of agentFileMutations) {
              const detail = [
                record.removedKeys.length > 0 ? `removed=${record.removedKeys.join(",")}` : null,
                record.preservedKeys.length > 0 ? `preserved=${record.preservedKeys.join(",")}` : null,
              ].filter(Boolean);
              deps.logger.warn(
                `agent-files: ${record.action} agents/${record.id}/agent.json (${[writer, ...detail].join(", ")})`,
              );
            }
          };
          const auditRecordBase = {
            ts: new Date().toISOString(),
            source: "config-io" as const,
            event: "config.write" as const,
            configPath,
            pid: process.pid,
            ppid: process.ppid,
            cwd: process.cwd(),
            argv: process.argv.slice(0, 8),
            execArgv: process.execArgv.slice(0, 8),
            watchMode: deps.env.PLAYER_ONE_WATCH_MODE === "1",
            watchSession:
              typeof deps.env.PLAYER_ONE_WATCH_SESSION === "string" &&
              deps.env.PLAYER_ONE_WATCH_SESSION.trim().length > 0
                ? deps.env.PLAYER_ONE_WATCH_SESSION.trim()
                : null,
            watchCommand:
              typeof deps.env.PLAYER_ONE_WATCH_COMMAND === "string" &&
              deps.env.PLAYER_ONE_WATCH_COMMAND.trim().length > 0
                ? deps.env.PLAYER_ONE_WATCH_COMMAND.trim()
                : null,
            existsBefore: snapshot.exists,
            previousHash: previousHash ?? null,
            nextHash,
            previousBytes,
            nextBytes,
            changedPathCount: typeof changedPathCount === "number" ? changedPathCount : null,
            hasMetaBefore,
            hasMetaAfter,
            gatewayModeBefore,
            gatewayModeAfter,
            suspicious: suspiciousReasons,
          };
          const appendWriteAudit = async (result: ConfigWriteAuditResult, err?: unknown) => {
            const errorCode =
              err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : undefined;
            const errorMessage =
              err && typeof err === "object" && "message" in err && typeof err.message === "string"
                ? err.message
                : undefined;
            await appendConfigWriteAuditRecord(deps, {
              ...auditRecordBase,
              agentFiles: agentFileMutations,
              result,
              nextHash: result === "failed" ? null : auditRecordBase.nextHash,
              nextBytes: result === "failed" ? null : auditRecordBase.nextBytes,
              errorCode,
              errorMessage,
            });
          };

          const tmp = path.join(dir, `${path.basename(writePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
          // Only ever created when `rootChanged`; the unlink paths below are
          // no-ops otherwise.
          const preStageIdentity = readConfigSourceIdentityNow();
          assertConfigSourceUnchanged({
            expected: expectedIdentity,
            actual: preStageIdentity,
            phase: "pre-commit validation",
          });
          await deps.fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
          await tightenStateDirPermissionsIfNeeded({
            configPath: writePath,
            env: deps.env,
            homedir: deps.homedir,
            fsModule: deps.fs,
          });
          let stagedAgentFiles: ReturnType<typeof stageAgentEntryFileChanges> | null = null;
          let standingBackupPrepared = false;
          let rootPersisted = false;
          let stageCommitted = false;
          try {
            if (standingBackupArtifact) {
              await prepareRawConfigPostCommitArtifact({
                artifact: standingBackupArtifact,
                configPath: writePath,
                protectedSources: [expectedIdentity, committedRootIdentity],
                deps,
              });
              standingBackupPrepared = true;
            }
            const immediatelyBeforeStage = readConfigSourceIdentityNow();
            assertConfigSourceUnchanged({
              expected: preStageIdentity,
              actual: immediatelyBeforeStage,
              phase: "standing backup preparation",
            });
            stagedAgentFiles = stageAgentEntryFileChanges({
              configPath,
              lease,
              candidateConfig: outputConfig,
              deleteAgentIds: options.agentFileDeleteIds,
              reviveAgentIds: options.agentFileReviveIds,
              authoritativeAgentIds: options.agentFileAuthoritativeIds,
              expectedSource: {
                mode: immediatelyBeforeStage.agentFilesMode,
                hash: immediatelyBeforeStage.agentFilesHash,
                hasConfigSources: immediatelyBeforeStage.agentFilesPresent,
              },
              env: deps.env,
              fsModule: deps.fs,
            });
            agentFileMutations = stagedAgentFiles.records;
            const afterStageIdentity = readConfigSourceIdentityNow();
            assertNonAgentConfigSourcesUnchanged({
              expected: immediatelyBeforeStage,
              actual: afterStageIdentity,
              phase: "agent-file staging",
            });
            const committedIdentity: ConfigSourceIdentity = {
              ...committedRootIdentity,
              canonicalPath,
              agentFilesMode: afterStageIdentity.agentFilesMode,
              agentFilesPresent: afterStageIdentity.agentFilesPresent,
              agentFilesHash: afterStageIdentity.agentFilesHash,
            };
            let writeResult: ConfigWriteAuditResult = rootChanged ? "rename" : "unchanged";
            if (rootChanged) {
              await deps.fs.promises.writeFile(tmp, json, {
                encoding: "utf-8",
                mode: 0o600,
              });
              if (standingBackupArtifact) {
                await syncConfigFilePath(tmp, deps.fs.promises);
              }

              const candidateIncludesNow: ConfigIncludeIdentityCollector = new Map();
              resolveConfigIncludesForRead(stampedOutputConfig, configPath, deps, candidateIncludesNow);
              const candidateIdentityNow: ConfigSourceIdentity = {
                ...createConfigSourceIdentity({
                  configPath,
                  exists: true,
                  raw: json,
                  includes: candidateIncludesNow,
                  deps,
                }),
                canonicalPath,
              };
              assertConfigSourceUnchanged({
                expected: committedIdentity,
                actual: candidateIdentityNow,
                phase: "candidate include validation",
              });
              assertConfigSourceUnchanged({
                expected: afterStageIdentity,
                actual: readConfigSourceIdentityNow(),
                phase: "atomic replace",
              });
              assertConfigWriteLeaseForPath(lease, configPath);

              let renamed = false;
              try {
                // A hard link to the replaced config is emptied (#95).
                await replaceByRename(
                  tmp,
                  writePath,
                  (from, to) => deps.fs.promises.rename(from, to),
                  (from, to) => deps.fs.renameSync(from, to),
                );
                renamed = true;
              } catch (err) {
                const code = (err as { code?: string }).code;
                // Windows doesn't reliably support atomic replace via rename when dest exists.
                if (code === "EPERM" || code === "EEXIST") {
                  assertConfigWriteLeaseForPath(lease, configPath);
                  await deps.fs.promises.copyFile(tmp, writePath);
                  rootPersisted = true;
                  persistedState.commit = {
                    sourceIdentity: committedIdentity,
                    sourceConfig: stampedOutputConfig,
                  };
                  if (standingBackupArtifact) {
                    await syncConfigFilePath(writePath, deps.fs.promises);
                  }
                  await deps.fs.promises.chmod(writePath, 0o600).catch(() => {
                    // best-effort
                  });
                  await deps.fs.promises.unlink(tmp).catch(() => {
                    // best-effort
                  });
                  if (standingBackupArtifact) {
                    await syncConfigDirectory(path.dirname(writePath), deps.fs.promises);
                  }
                  writeResult = "copy-fallback";
                } else {
                  await deps.fs.promises.unlink(tmp).catch(() => {
                    // best-effort
                  });
                  throw err;
                }
              }
              if (renamed) {
                rootPersisted = true;
                persistedState.commit = {
                  sourceIdentity: committedIdentity,
                  sourceConfig: stampedOutputConfig,
                };
                if (standingBackupArtifact) {
                  await syncConfigDirectory(path.dirname(writePath), deps.fs.promises);
                }
              }
            } else {
              // Nothing to write: the serialised root is the file already on
              // disk. Prove it is still that file, re-check the lease, and fall
              // through -- the staged agent files below are the real change, and
              // they commit exactly as they would after a root write.
              assertConfigSourceUnchanged({
                expected: afterStageIdentity,
                actual: readConfigSourceIdentityNow(),
                phase: "unchanged root commit",
              });
              assertConfigWriteLeaseForPath(lease, configPath);
            }
            // The root and agent files are now one committed transaction. Advance
            // provenance and invalidate byte caches before any runtime refresh can fail.
            clearConfigCache();
            clearConfigSnapshotCache();
            snapshotCacheClearedOnCommit = true;
            registerConfigSourceLineage(committedIdentity, stampedConfigWithAgents, stampedOutputConfig);
            stagedAgentFiles.commit();
            stageCommitted = true;
            if (deps.fs === fs) {
              // What was just committed, includes resolved and checked before the commit: never a reread, which can fail.
              const committed = composeAgentsListFromFiles(outputSource as PlayerOneConfig, { env: deps.env });
              notifyConfigCommitted(configPath, committed as Record<string, unknown>, { seedWhenCold: true });
            }
            // An agent-file-only commit still PERSISTED something. Without this
            // a later failure would surface as an unpersisted write, and the
            // caller would be invited to replay a create that already landed.
            if (!persistedState.commit && stagedAgentFiles.changed) {
              persistedState.commit = {
                sourceIdentity: committedIdentity,
                sourceConfig: stampedOutputConfig,
              };
            }
            if (standingBackupArtifact) {
              await publishRawConfigPostCommitArtifact({
                artifact: standingBackupArtifact,
                configPath: writePath,
                protectedSources: [expectedIdentity, committedRootIdentity],
                deps,
              });
              standingBackupPrepared = false;
            }
            // `.bak` backs up the ROOT document, so it rotates only when the root
            // was actually replaced. Rotating for an agent-file-only commit costs
            // a generation of real history and gains a duplicate of the file
            // already on disk -- and the surviving .bak, describing an EARLIER
            // root, is the more useful thing to keep.
            //
            // `writeRawConfigStructuralTransaction` deliberately keeps the wider
            // `rootPersisted || stagedAgentFiles.changed` rule: there the
            // agent-file migration IS the event, and a root checkpoint taken at
            // that moment is worth a generation. An ordinary create or delete is
            // not that.
            if (rootPersisted) {
              await maintainConfigBackupsFromRaw({
                configPath: writePath,
                previousRaw: snapshot.raw,
                deps,
              });
            }
            if (rootPersisted) {
              logConfigOverwrite();
              logConfigWriteAnomalies();
            }
            // NOT gated on `rootPersisted`: in files-only mode the whole point
            // is that the root document does not move, so this is the only line
            // that says an agent's registration changed (#663).
            logAgentFileMutations();
            await appendWriteAudit(writeResult);
            return {
              sourceIdentity: committedIdentity,
              sourceConfig: stampedOutputConfig,
            } satisfies ConfigWriteCommitResult;
          } catch (err) {
            await deps.fs.promises.unlink(tmp).catch(() => {
              // best-effort
            });
            if (rootPersisted || stageCommitted) {
              stagedAgentFiles?.commit();
              clearConfigCache();
              if (!snapshotCacheClearedOnCommit) {
                clearConfigSnapshotCache();
                snapshotCacheClearedOnCommit = true;
              } else {
                configSnapshotCache = null;
              }
            } else {
              let rollbackError: unknown;
              try {
                stagedAgentFiles?.rollback();
              } catch (error) {
                rollbackError = error;
              }
              if (standingBackupPrepared && standingBackupArtifact) {
                await cleanupRawConfigPostCommitArtifact({
                  artifact: standingBackupArtifact,
                  deps,
                });
                standingBackupPrepared = false;
              }
              if (rollbackError) {
                await appendWriteAudit("failed", err);
                // oxlint-disable-next-line preserve-caught-error -- the AggregateError already carries `cause` and both errors.
                throw new AggregateError(
                  [err, rollbackError],
                  "config write failed and staged agent files could not be restored",
                  { cause: err },
                );
              }
            }
            await appendWriteAudit("failed", err);
            throw err;
          }
        },
      );
    } catch (error) {
      const persistedCommit = persistedState.commit;
      if (persistedCommit) {
        // The authoritative root was replaced. Ownership loss, backup/audit
        // failure, or release failure after this point must never masquerade
        // as an unpersisted write that callers may safely replay.
        clearConfigCache();
        if (!snapshotCacheClearedOnCommit) {
          clearConfigSnapshotCache();
        } else {
          configSnapshotCache = null;
        }
        registerConfigSourceLineage(persistedCommit.sourceIdentity, persistedCommit.sourceConfig);
        throw new ConfigPersistedWriteError(persistedCommit, error);
      }
      throw error;
    }
  }

  async function writeConfigFile(cfg: PlayerOneConfig, options: ConfigWriteOptions = {}): Promise<void> {
    await writeConfigFileWithCommit(cfg, options);
  }

  return {
    configPath,
    loadConfig,
    readConfigFileSnapshot,
    readConfigFileSnapshotForWrite,
    readConfigSourceIdentityNow,
    readGatewayBootConfigSnapshot,
    writeRawConfigStructuralTransaction,
    writeConfigFile,
    writeConfigFileWithCommit,
  };
}

// NOTE: These wrappers intentionally do *not* cache the resolved config path at
// module scope. `PLAYER_ONE_CONFIG_PATH` (and friends) are expected to work even
// when set after the module has been imported (tests, one-off scripts, etc.).
const DEFAULT_CONFIG_CACHE_MS = 200;
const AUTO_OWNER_DISPLAY_SECRET_BY_PATH = new Map<string, string>();
// The write `loadConfig()` starts when it generates a secret, keyed by config
// path. A Map rather than a Set so the write can be AWAITED: `loadConfig()` is
// synchronous and returns while that write is still running, and until this
// existed nothing -- no shutdown path, no test -- could tell when it finished.
// See `whenOwnerDisplaySecretPersisted`.
const AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT = new Map<string, Promise<void>>();
const AUTO_OWNER_DISPLAY_SECRET_PERSIST_WARNED = new Set<string>();
let configCache: {
  configPath: string;
  expiresAt: number;
  config: PlayerOneConfig;
} | null = null;
// Stat-validated source-snapshot cache. readConfigFileSnapshot[ForWrite] runs the
// full read+parse+include+envsub+validate+defaults pipeline on every call, and the
// runtime calls it once PER TURN (prepareAgentCommandExecution); on a network PVC
// that is tens of ms of uncached I/O+CPU on an UNCHANGING file. This memoises the
// last VALID result keyed on configPath+mtime+size, so a byte-stable config collapses
// the call to a single fs.stat + a structured clone. Invalidated automatically by any
// write that advances mtime/size (external edits, hot reload, other processes) and
// explicitly by clearConfigSnapshotCache() on in-process writeConfigFile. Deliberately
// NOT cleared by clearConfigCache(), which runs every turn via setRuntimeConfigSnapshot
// without the file changing. Mirrors the commit-1959adc stat-cache (src/infra/file-cache.ts).
let configSnapshotCache: {
  configPath: string;
  mtimeMs: number;
  size: number;
  /** Change-detector for <state>/agents/<id>/agent.json, which the composed
   *  agents.list depends on but 1p.json's stat cannot see. */
  agentsFingerprint: string | null;
  result: ReadConfigFileSnapshotInternalResult;
} | null = null;

function cloneSnapshotResult(
  result: ReadConfigFileSnapshotInternalResult,
): ReadConfigFileSnapshotInternalResult | null {
  try {
    // Decouple the cached copy from every returned value so no consumer can
    // mutate the cache (and vice-versa). Cheap (~1-2ms) next to the ~50ms read.
    return structuredClone(result);
  } catch {
    // Non-cloneable payload (should not happen for plain config data) -> skip caching.
    return null;
  }
}

let runtimeConfigSnapshot: PlayerOneConfig | null = null;
let runtimeConfigSourceSnapshot: PlayerOneConfig | null = null;
let runtimeConfigSnapshotRefreshHandler: RuntimeConfigSnapshotRefreshHandler | null = null;
type ConfigRefreshRetryReceipt = {
  intentDigest: string;
  committedSource: ConfigSourceIdentity;
  committedSourceConfig: PlayerOneConfig;
};
const configRefreshRetryReceipts = new WeakMap<ConfigWriteOptions, ConfigRefreshRetryReceipt>();

function configWriteIntentDigest(cfg: PlayerOneConfig, options: ConfigWriteOptions): string | null {
  try {
    return hashConfigSourceRaw(
      JSON.stringify({
        config: cfg,
        expectedConfigPath: options.expectedConfigPath,
        unsetPaths: options.unsetPaths,
        agentFileDeleteIds: options.agentFileDeleteIds,
        agentFileReviveIds: options.agentFileReviveIds,
      }),
    );
  } catch {
    return null;
  }
}

function resolveConfigCacheMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PLAYER_ONE_CONFIG_CACHE_MS?.trim();
  if (raw === "" || raw === "0") {
    return 0;
  }
  if (!raw) {
    return DEFAULT_CONFIG_CACHE_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_CONFIG_CACHE_MS;
  }
  return Math.max(0, parsed);
}

function shouldUseConfigCache(env: NodeJS.ProcessEnv): boolean {
  if (env.PLAYER_ONE_DISABLE_CONFIG_CACHE?.trim()) {
    return false;
  }
  return resolveConfigCacheMs(env) > 0;
}

export function clearConfigCache(): void {
  configCache = null;
  noteConfigCacheCleared();
}

// The snapshot cache is validated on EVERY read by mtime+size, so external edits
// invalidate it automatically. This explicit reset is for in-process writes
// (writeConfigFile) and test isolation; it is deliberately NOT wired into
// clearConfigCache()/setRuntimeConfigSnapshot(), which run every turn WITHOUT the
// file changing -- clearing there would defeat the cache entirely.
export function clearConfigSnapshotCache(): void {
  configSnapshotCache = null;
  // The one in-process signal that a config write committed, and so the one
  // place the roster-derived caches elsewhere (is this agent jailed, which
  // skills tree does it load) can hang an invalidation that no future writer
  // has to remember. It fires on agent-file-only commits too, which is the
  // change neither the root document's stat nor the agents directory's mtime
  // can see -- an in-place edit of an existing agent.json. See
  // config/config-source-key.ts.
  noteConfigSourcesChanged();
}

/** Carry opaque read authority only across an explicit in-process derivation. */
export function inheritConfigSourceLineage(
  source: PlayerOneConfig,
  ...targets: PlayerOneConfig[]
): ConfigSourceIdentity | null {
  const identity = resolveConfigWriteBaseline({
    canonicalPath: canonicalizeConfigPathSync(resolveConfigPath()),
    candidate: source,
  });
  if (!identity) {
    return null;
  }
  registerConfigSourceLineage(identity, ...targets);
  return identity;
}

export function setRuntimeConfigSnapshot(
  config: PlayerOneConfig,
  sourceConfig?: PlayerOneConfig,
  sourceIdentity?: ConfigSourceIdentity,
): void {
  // The secrets-runtime refresh path pins snapshots from the config that was
  // just written to disk, without re-running io.loadConfig() -- compose the
  // per-agent files here too so the runtime view always includes them. The
  // SOURCE snapshot stays uncomposed on purpose: it mirrors the on-disk file,
  // and the write-time merge-patch projects against it. No-op (same
  // reference) when PLAYER_ONE_AGENT_FILES is off or no files exist.
  // The runtime view also carries the compaction and context-pruning
  // defaults, so a snapshot pinned from the on-disk shape (secrets refresh
  // after a write, sanitised boot) answers loadConfig() exactly as a fresh
  // io.loadConfig() would. Both appliers are no-ops when the operator set the
  // values, and the SOURCE snapshot below stays untouched.
  runtimeConfigSnapshot = applyCompactionDefaults(
    applySentryDefaults(composeAgentsListFromFiles(config, { logger: configLogger })),
  );
  runtimeConfigSourceSnapshot = sourceConfig ?? null;
  const canonicalPath = canonicalizeConfigPathSync(resolveConfigPath());
  const inheritedIdentity = sourceIdentity
    ? resolveConfigWriteBaseline({
        canonicalPath,
        candidate: sourceConfig ?? config,
        explicit: sourceIdentity,
      })
    : inheritConfigSourceLineage(sourceConfig ?? config);
  if (inheritedIdentity) {
    registerConfigSourceLineage(inheritedIdentity, runtimeConfigSnapshot, runtimeConfigSourceSnapshot);
  }
  clearConfigCache();
  const activeConfigPath = resolveConfigPath();
  if (hasConfigCommittedListeners() && configSourceCacheKey(activeConfigPath) !== null) {
    try {
      notifyConfigCommitted(activeConfigPath, readConfigSourceForProjection(activeConfigPath), {
        seedWhenCold: false,
      });
    } catch {
      // Never refresh last-good caches from an in-memory snapshot when disk cannot be parsed.
    }
  }
}

export function clearRuntimeConfigSnapshot(): void {
  runtimeConfigSnapshot = null;
  runtimeConfigSourceSnapshot = null;
  clearConfigCache();
}

export function getRuntimeConfigSnapshot(): PlayerOneConfig | null {
  return runtimeConfigSnapshot;
}

export function getRuntimeConfigSourceSnapshot(): PlayerOneConfig | null {
  return runtimeConfigSourceSnapshot;
}

function isCompatibleTopLevelRuntimeProjectionShape(params: {
  runtimeSnapshot: PlayerOneConfig;
  candidate: PlayerOneConfig;
}): boolean {
  const runtime = params.runtimeSnapshot as Record<string, unknown>;
  const candidate = params.candidate as Record<string, unknown>;
  for (const key of Object.keys(runtime)) {
    if (!Object.hasOwn(candidate, key)) {
      return false;
    }
    const runtimeValue = runtime[key];
    const candidateValue = candidate[key];
    const runtimeType = Array.isArray(runtimeValue) ? "array" : runtimeValue === null ? "null" : typeof runtimeValue;
    const candidateType = Array.isArray(candidateValue)
      ? "array"
      : candidateValue === null
        ? "null"
        : typeof candidateValue;
    if (runtimeType !== candidateType) {
      return false;
    }
  }
  return true;
}

export function projectConfigOntoRuntimeSourceSnapshot(config: PlayerOneConfig): PlayerOneConfig {
  if (!runtimeConfigSnapshot || !runtimeConfigSourceSnapshot) {
    return config;
  }
  if (config === runtimeConfigSnapshot) {
    return runtimeConfigSourceSnapshot;
  }
  // This projection expects callers to pass config objects derived from the
  // active runtime snapshot (for example shallow/deep clones with targeted edits).
  // For structurally unrelated configs, skip projection to avoid accidental
  // merge-patch deletions or reintroducing resolved values into source refs.
  if (
    !isCompatibleTopLevelRuntimeProjectionShape({
      runtimeSnapshot: runtimeConfigSnapshot,
      candidate: config,
    })
  ) {
    return config;
  }
  const runtimePatch = createMergePatch(runtimeConfigSnapshot, config);
  const projected = coerceConfig(applyMergePatch(runtimeConfigSourceSnapshot, runtimePatch));
  const inheritedIdentity = resolveConfigWriteBaseline({
    canonicalPath: canonicalizeConfigPathSync(resolveConfigPath()),
    candidate: config,
  });
  if (inheritedIdentity) {
    registerConfigSourceLineage(inheritedIdentity, projected);
  }
  return projected;
}

export function setRuntimeConfigSnapshotRefreshHandler(
  refreshHandler: RuntimeConfigSnapshotRefreshHandler | null,
): void {
  runtimeConfigSnapshotRefreshHandler = refreshHandler;
}

export function loadConfig(): PlayerOneConfig {
  // applyProvidersOverlay merges the providers-store connections into
  // models.providers (config wins in transition; memoised by config identity +
  // store revision; fail-open). Applied at every return path -- the raw config
  // is what gets cached, so a store change is picked up via the overlay memo
  // without invalidating the config cache.
  if (runtimeConfigSnapshot) {
    return applyProvidersOverlay(runtimeConfigSnapshot);
  }
  const io = createConfigIO();
  const configPath = io.configPath;
  const now = Date.now();
  if (shouldUseConfigCache(process.env)) {
    const cached = configCache;
    if (cached && cached.configPath === configPath && cached.expiresAt > now) {
      return applyProvidersOverlay(cached.config);
    }
  }
  const config = io.loadConfig();
  if (shouldUseConfigCache(process.env)) {
    const cacheMs = resolveConfigCacheMs(process.env);
    if (cacheMs > 0) {
      configCache = {
        configPath,
        expiresAt: now + cacheMs,
        config,
      };
    }
  }
  return applyProvidersOverlay(config);
}

export async function readBestEffortConfig(): Promise<PlayerOneConfig> {
  const snapshot = await readConfigFileSnapshot();
  return snapshot.valid ? loadConfig() : snapshot.config;
}

export async function readConfigFileSnapshot(): Promise<ConfigFileSnapshot> {
  return await createConfigIO().readConfigFileSnapshot();
}

export async function readGatewayBootConfigSnapshot(): Promise<ConfigFileSnapshot> {
  return await createConfigIO().readGatewayBootConfigSnapshot();
}

export async function readConfigFileSnapshotForWrite(
  options: ReadConfigFileSnapshotForWriteOptions = {},
): Promise<ReadConfigFileSnapshotForWriteResult> {
  return await createConfigIO().readConfigFileSnapshotForWrite(options);
}

/**
 * Wait for the background config write that `loadConfig()` starts when it has
 * to auto-generate `commands.ownerDisplaySecret`.
 *
 * `loadConfig()` is synchronous, so it cannot await that write and returns
 * while it is still going. The write is not finished when the secret becomes
 * readable either: `writeConfigFile` publishes the config by rename and only
 * then rotates `<config>.bak` and appends to `<state>/logs/config-audit.jsonl`,
 * both inside the state directory. A caller that tears the state directory down
 * on the strength of having read the secret races those two writes -- which is
 * how `rmdir` came back ENOTEMPTY on a temp home (#670).
 *
 * Pass a config path to wait for that one, or nothing to wait for every pending
 * write. The loop is bounded because a fresh generation could start while we
 * wait; there is no supported flow that starts more than one.
 */
export async function whenOwnerDisplaySecretPersisted(configPath?: string): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    const pending =
      configPath === undefined
        ? [...AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.values()]
        : [AUTO_OWNER_DISPLAY_SECRET_PERSIST_IN_FLIGHT.get(configPath)].filter(
            (entry): entry is Promise<void> => entry !== undefined,
          );
    if (pending.length === 0) {
      return;
    }
    await Promise.all(pending);
  }
}

export async function writeRawConfigStructuralTransaction<T>(params: {
  configPath: string;
  env?: NodeJS.ProcessEnv;
  label: string;
  mutate: RawConfigStructuralTransactionOptions<T>["mutate"];
  configWriteLease?: ConfigWriteLease;
}): Promise<T> {
  return await createConfigIO({
    configPath: params.configPath,
    env: params.env,
  }).writeRawConfigStructuralTransaction({
    label: params.label,
    mutate: params.mutate,
    configWriteLease: params.configWriteLease,
  });
}

/**
 * What a committed write does to the running gateway: the refresh handler's
 * rebuild (secrets, channels), or a plain reload of the snapshot. Run after the
 * write's lock is released (`writeConfigFile`).
 */
async function refreshRuntimeAfterWrite(params: {
  io: ReturnType<typeof createConfigIO>;
  committedSource: ConfigSourceIdentity;
  committedSourceConfig: PlayerOneConfig;
  hadBothSnapshots: boolean;
  hadRuntimeSnapshot: boolean;
}): Promise<void> {
  const { io, committedSource, committedSourceConfig } = params;
  const refreshHandler = runtimeConfigSnapshotRefreshHandler;
  if (refreshHandler) {
    try {
      const refreshed = await refreshHandler.refresh({ sourceConfig: committedSourceConfig });
      if (refreshed) {
        return;
      }
    } catch (error) {
      try {
        refreshHandler.clearOnRefreshFailure?.();
      } catch {
        // Keep the original refresh failure as the surfaced error.
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new ConfigRuntimeRefreshError(
        `Config was written to ${io.configPath}, but runtime snapshot refresh failed: ${detail}`,
        { cause: error },
      );
    }
  }
  if (params.hadBothSnapshots) {
    const fresh = io.loadConfig();
    setRuntimeConfigSnapshot(fresh, committedSourceConfig, committedSource);
    return;
  }
  if (params.hadRuntimeSnapshot) {
    clearRuntimeConfigSnapshot();
  }
}

export async function writeConfigFile(cfg: PlayerOneConfig, options: ConfigWriteOptions = {}): Promise<void> {
  const io = createConfigIO();
  /** Is there a persisted source a candidate could be stale against? */
  const hasPersistedConfigSource = (): boolean => {
    const identity = io.readConfigSourceIdentityNow();
    return identity.exists || identity.agentFilesPresent || identity.includes.length > 0;
  };
  let persistedReceipt: ConfigRefreshRetryReceipt | null = null;
  try {
    await withConfigWriteLease(
      {
        configPath: io.configPath,
        label: "config-runtime-write",
        lease: options.configWriteLease,
      },
      async (lease) => {
        const canonicalPath = canonicalizeConfigPathSync(io.configPath);
        const hadRuntimeSnapshot = Boolean(runtimeConfigSnapshot);
        const hadBothSnapshots = Boolean(runtimeConfigSnapshot && runtimeConfigSourceSnapshot);
        const intentDigest = configWriteIntentDigest(cfg, options);
        const retryReceipt = configRefreshRetryReceipts.get(options);
        let committedSource: ConfigSourceIdentity;
        let committedSourceConfig: PlayerOneConfig;
        if (retryReceipt && intentDigest === retryReceipt.intentDigest) {
          const current = await io.readConfigFileSnapshotForWrite();
          if (!current.snapshot.valid) {
            throw new ConfigRuntimeRefreshError(
              `Config was written to ${io.configPath}, but its persisted state could not be reread for runtime refresh.`,
            );
          }
          if (
            current.writeOptions.expectedConfigSource &&
            configSourceIdentitiesEqual(retryReceipt.committedSource, current.writeOptions.expectedConfigSource)
          ) {
            // The prior call committed successfully and failed only while
            // refreshing runtime state. Retry that refresh without rewriting.
            committedSource = retryReceipt.committedSource;
            committedSourceConfig = retryReceipt.committedSourceConfig;
            persistedReceipt = retryReceipt;
          } else {
            configRefreshRetryReceipts.delete(options);
            throw new ConfigWriteConflictError("Config changed after the persisted refresh failure; reload and retry.");
          }
        } else {
          configRefreshRetryReceipts.delete(options);
          let persistedWriteError: ConfigPersistedWriteError | null = null;
          let expectedConfigSource = options.expectedConfigSource;
          if (!expectedConfigSource) {
            expectedConfigSource = resolveConfigWriteBaseline({ canonicalPath, candidate: cfg }) ?? undefined;
          }
          if (!expectedConfigSource && hadBothSnapshots && hasPersistedConfigSource()) {
            // Runtime projection is a shape conversion, not write authority.
            // Letting its ambient source snapshot supply the baseline would
            // authorize any unrelated naked object passed to this wrapper.
            //
            // Scoped to a source that actually exists, using the same predicate
            // the commit path applies. A first create has nothing to be stale
            // against, and refusing it strands a gateway that holds a runtime
            // snapshot but has no config file yet -- the reload this message
            // asks for reads the same absent file and fails identically, so no
            // retry can ever succeed (#450).
            throw new ConfigWriteConflictError(
              "Config write candidate has no source baseline; reload the config and retry.",
            );
          }

          let nextCfg = cfg;
          if (hadBothSnapshots) {
            const runtimePatch = createMergePatch(runtimeConfigSnapshot!, cfg);
            nextCfg = coerceConfig(applyMergePatch(runtimeConfigSourceSnapshot!, runtimePatch));
          }
          const sameConfigPath =
            options.expectedConfigPath === undefined || options.expectedConfigPath === io.configPath;
          let committed: ConfigWriteCommitResult;
          try {
            committed = await io.writeConfigFileWithCommit(nextCfg, {
              envSnapshotForRestore: sameConfigPath ? options.envSnapshotForRestore : undefined,
              expectedConfigPath: sameConfigPath ? io.configPath : undefined,
              expectedConfigSource,
              configWriteLease: lease,
              unsetPaths: options.unsetPaths,
              agentFileDeleteIds: options.agentFileDeleteIds,
              agentFileReviveIds: options.agentFileReviveIds,
              writerLabel: options.writerLabel,
            });
          } catch (error) {
            if (!(error instanceof ConfigPersistedWriteError)) {
              throw error;
            }
            persistedWriteError = error;
            committed = error.commit;
          }
          committedSource = committed.sourceIdentity;
          committedSourceConfig = committed.sourceConfig;
          if (intentDigest) {
            persistedReceipt = {
              intentDigest,
              committedSource,
              committedSourceConfig,
            };
            configRefreshRetryReceipts.set(options, persistedReceipt);
          }
          if (persistedWriteError) {
            throw new ConfigRuntimeRefreshError(persistedWriteError.message, {
              cause: persistedWriteError,
            });
          }
        }
        // THE RUNTIME REFRESH RUNS AFTER THE LOCK IS RELEASED, not under it. It
        // resolves secrets and applies channel changes behind the hot-reload
        // queue, which at boot can take seconds, and every other writer used to
        // wait behind it for the lock; one boot writer was refused (#879). The
        // write is durable here. Refreshes still run in commit order, and this
        // call returns (or throws the refresh failure) only once its own has
        // run, as before; a nested writer's waits for the outer release.
        const receipt = persistedReceipt;
        // Registered, never awaited here: it waits for this lease's release.
        void deferUntilConfigWriteLeaseReleased(lease, async () => {
          try {
            await refreshRuntimeAfterWrite({
              io,
              committedSource,
              committedSourceConfig,
              hadBothSnapshots,
              hadRuntimeSnapshot,
            });
          } catch (error) {
            if (receipt) {
              configRefreshRetryReceipts.set(options, receipt);
            }
            throw error;
          }
        });
      },
    );
  } catch (error) {
    if (!persistedReceipt) {
      throw error;
    }
    // The root commit is durable, even if the outer ownership assertion or
    // release failed after refresh work. Retain the receipt so an exact retry
    // can verify the committed identity and refresh without rewriting.
    configRefreshRetryReceipts.set(options, persistedReceipt);
    if (error instanceof ConfigRuntimeRefreshError) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigRuntimeRefreshError(
      `Config was written to ${io.configPath}, but post-commit lock finalization failed: ${detail}`,
      { cause: error },
    );
  }
  // A caller-supplied lease can still fail while its outer holder finalizes
  // after this nested writer returns. Keep the weak, exact-options receipt so
  // that failure can be reported as persisted and an exact retry can refresh
  // without writing the root or agent files again. The entry disappears with
  // the caller's options object and is identity-checked before reuse.
  if (!options.configWriteLease) {
    configRefreshRetryReceipts.delete(options);
  }
}
