import { constants as fsConstants, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME } from "../a2a/identity.js";
import { AWS_CONFIG_FILE_ENV, AWS_SHARED_CREDENTIALS_FILE_ENV } from "../agents/aws-credentials.js";
import { describePermissionChange } from "../canon/exec-permission-modes.js";
import { resolveConfigHomeFile } from "../canon/paths.js";
import {
  describeInstructionFileChangeRefusal,
  describeInstructionFolderChangeRefusal,
} from "../canon/permission-requests-instructions.js";
import { AGENTS_BACKUP_BASENAME, AGENTS_BACKUP_PENDING_BASENAME } from "../config/agent-files-backup-names.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import {
  resolveCanonicalConfigPath,
  resolveConfigPath,
  resolveDefaultConfigCandidates,
  resolveStateDir,
} from "../config/paths.js";
import { holdsSharedInstructionFile, sharedInstructionFileAt } from "../instructions/locations.js";
import { resolveJournalDbFilePath } from "../player-one-db/journal-store-path.js";
import { resolveOrchestrationDbPath } from "../player-one-db/orchestration-store-path.js";
import { resolveBoundaryPath, type ResolvedBoundaryPathKind } from "./boundary-path.js";
import { resolveExecApprovalsPath } from "./exec-approvals.js";
import { sameFileIdentity } from "./file-identity.js";
import {
  openFileWithinRoot,
  openWritableFileWithinRoot,
  resolveOpenedFileRealPathForHandle,
  type SafeOpenResult,
} from "./fs-safe.js";
import { resolveDiagnosticsDir } from "./heap-snapshot-paths.js";
import { resolveManagedPlayerOneTmpDir } from "./managed-temp.js";
import { isNotFoundPathError, isPathInside } from "./path-guards.js";
import { gatewayToolConfigPaths } from "./tool-config-paths.js";

export type AgentFileOperation =
  | "read"
  | "write"
  | "edit"
  | "patch"
  | "copy"
  | "move"
  | "delete"
  | "tail"
  | "serve"
  | "source";

export type AgentProtectedPathSpec = {
  path: string;
  kind?: "file" | "tree";
  label?: string;
};

export type AgentProtectedPathPolicyOptions = {
  /** Explicit file-capability roots, normally the current agent workspace and media roots. */
  capabilityRoots?: readonly string[];
  /** Runtime-owned paths outside the standard state layout, such as a custom agentDir. */
  additionalProtectedPaths?: readonly (string | AgentProtectedPathSpec)[];
  env?: NodeJS.ProcessEnv;
  homedir?: () => string;
};

export type AgentPathRequest = {
  path: string;
  operation: AgentFileOperation;
  cwd?: string;
};

export type AgentPathCheckOptions = {
  /**
   * Leave out the hardlink rule, for a caller that serves hardlinked files on
   * purpose (a hosted site whose assets a package manager linked). The
   * protected-store check is the same either way.
   */
  allowHardlinks?: boolean;
};

export type ValidatedAgentPath = {
  requestedPath: string;
  absolutePath: string;
  canonicalPath: string;
  exists: boolean;
  kind: ResolvedBoundaryPathKind;
};

export type OpenedAgentFile = SafeOpenResult & {
  requestedPath: string;
};

export type PreparedAgentParent = {
  handle: FileHandle;
  parentRealPath: string;
  targetPath: string;
  mutationPath: string;
  targetStat: Stats;
};

/**
 * `siblings` is every file beside `path` whose name is `path`'s name and a dot
 * and more, with or without a dot in front: a store's backups and temp files
 * (`1p.json.bak.2`, `1p.json.good.2026-08-19`, `1p.json.broken.<time>`,
 * `.1p.json.previous.<id>.tmp`), which hold the same secrets as the store.
 * Matched against the spec's canonical path too, so a symlinked config's
 * copies beside its real file are covered.
 */
type InternalProtectedPathKind = "file" | "tree" | "siblings";

type InternalProtectedPathSpec = Required<Pick<AgentProtectedPathSpec, "path">> & {
  kind: InternalProtectedPathKind;
  label: string;
  allowCapabilityDescendants: boolean;
  allowAgentWorkspaceDescendants: boolean;
  /** Why the agent is refused, where there is more to say than "protected gateway path". */
  reason?: string;
};

type ResolvedPathSpec = InternalProtectedPathSpec & {
  lexicalPath: string;
  canonicalPath: string;
};

type ResolvedCapability = {
  lexicalPath: string;
  canonicalPath: string;
};

const SQLITE_COMPANION_SUFFIXES = ["", "-wal", "-shm", "-journal"] as const;

/**
 * The operations that change a file, which the shared instruction files refuse
 * (ALL-AGENTS.md, HARNESS-AGENTS.md, a project's PROJECT-AGENTS.md: Frank,
 * 22 Nov 2026, an agent changes them only with the operator's yes on a card).
 * Reading one stays open: it is in the prompts of the agents it is for. A copy
 * counts at both ends, so copying one away is refused too.
 */
const INSTRUCTION_FILE_CHANGES: ReadonlySet<AgentFileOperation> = new Set([
  "write",
  "edit",
  "patch",
  "copy",
  "move",
  "delete",
]);
const DEFAULT_BROKER_RUNTIME_DIR = "/run/player-one-vault";
/** On globalThis, as the kept policy below is, so the plugin loader's second copy of this module sees the same paths. */
const REGISTERED_PATHS_SLOT = Symbol.for("player-one.agent-protected-path.registered");
const registeredProtectedPaths: Map<symbol, AgentProtectedPathSpec> = ((
  globalThis as unknown as Record<symbol, Map<symbol, AgentProtectedPathSpec> | undefined>
)[REGISTERED_PATHS_SLOT] ??= new Map());

export class AgentProtectedPathError extends Error {
  readonly code = "AGENT_PROTECTED_PATH";
  readonly operation: AgentFileOperation;

  constructor(operation: AgentFileOperation, reason = "protected gateway path") {
    super(`Agent ${operation} blocked: ${reason}.`);
    this.name = "AgentProtectedPathError";
    this.operation = operation;
  }
}

function normalizeSpec(spec: string | AgentProtectedPathSpec): AgentProtectedPathSpec {
  return typeof spec === "string" ? { path: spec } : spec;
}

function sqlitePathSpecs(filePath: string, label: string): InternalProtectedPathSpec[] {
  return SQLITE_COMPANION_SUFFIXES.map((suffix) => ({
    path: `${filePath}${suffix}`,
    kind: "file",
    label,
    allowCapabilityDescendants: false,
    allowAgentWorkspaceDescendants: false,
  }));
}

function exactPathSpec(filePath: string, label: string): InternalProtectedPathSpec {
  return {
    path: filePath,
    kind: "file",
    label,
    allowCapabilityDescendants: false,
    allowAgentWorkspaceDescendants: false,
  };
}

/**
 * A file permissions live in (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md,
 * section 9 and decision 5): refused with the reason agents are given
 * everywhere else, so the file tools and the shell say the same thing.
 */
function permissionFileSpec(filePath: string, label: string): InternalProtectedPathSpec {
  return { ...exactPathSpec(filePath, label), reason: describePermissionChange(label) };
}

function siblingsPathSpec(filePath: string, label: string): InternalProtectedPathSpec {
  return { ...exactPathSpec(filePath, label), kind: "siblings" };
}

function treePathSpec(
  treePath: string,
  label: string,
  options: {
    allowCapabilityDescendants?: boolean;
    allowAgentWorkspaceDescendants?: boolean;
  } = {},
): InternalProtectedPathSpec {
  return {
    path: treePath,
    kind: "tree",
    label,
    allowCapabilityDescendants: options.allowCapabilityDescendants ?? false,
    allowAgentWorkspaceDescendants: options.allowAgentWorkspaceDescendants ?? false,
  };
}

function expandHome(input: string, homedir: () => string): string {
  if (input === "~") {
    return homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

function resolveInputPath(input: string, cwd: string, homedir: () => string): string {
  const trimmed = input.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Agent file path is empty or invalid");
  }
  const expanded = expandHome(trimmed, homedir);
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
}

function samePath(left: string, right: string): boolean {
  return isPathInside(left, right) && isPathInside(right, left);
}

function isStrictDescendant(root: string, candidate: string): boolean {
  return !samePath(root, candidate) && isPathInside(root, candidate);
}

/** Names differing only by case are one file on macOS and Windows, as `samePath` treats them. */
const foldsNameCase = process.platform === "darwin" || process.platform === "win32";

function isSiblingName(targetName: string, specName: string): boolean {
  const target = foldsNameCase ? targetName.toLowerCase() : targetName;
  const name = foldsNameCase ? specName.toLowerCase() : specName;
  return target.startsWith(`${name}.`) || target.startsWith(`.${name}.`);
}

function pathMatchesSpec(targetPath: string, specPath: string, kind: InternalProtectedPathKind): boolean {
  if (kind === "siblings") {
    return (
      samePath(path.dirname(specPath), path.dirname(targetPath)) &&
      isSiblingName(path.basename(targetPath), path.basename(specPath))
    );
  }
  return kind === "tree" ? isPathInside(specPath, targetPath) : samePath(specPath, targetPath);
}

function isAgentWorkspaceDescendant(agentRoot: string, targetPath: string): boolean {
  if (!isStrictDescendant(agentRoot, targetPath)) {
    return false;
  }
  const segments = path.relative(agentRoot, targetPath).split(path.sep);
  return segments.length >= 2 && segments[0].length > 0 && segments[1] === "workspace";
}

async function canonicalizeAbsolutePath(absolutePath: string): Promise<{
  canonicalPath: string;
  exists: boolean;
  kind: ResolvedBoundaryPathKind;
}> {
  const rootPath = path.parse(absolutePath).root;
  if (!rootPath) {
    throw new Error("Agent file path has no filesystem root");
  }
  const resolved = await resolveBoundaryPath({
    absolutePath,
    rootPath,
    boundaryLabel: "filesystem root",
  });
  return {
    canonicalPath: resolved.canonicalPath,
    exists: resolved.exists,
    kind: resolved.kind,
  };
}

/** The upload sessions' folder (`gateway/player-one-http/handler.ts`), or null when there is no managed temp root. */
function resolveUploadSessionsDir(): string | null {
  try {
    return path.join(resolveManagedPlayerOneTmpDir(), "workspace-uploads");
  } catch {
    return null;
  }
}

/**
 * The AWS SDK's profiles and credentials: the `~/.aws` tree (config,
 * credentials, the SSO token cache) under the home the SDK reads, and the
 * files the host names instead through AWS_CONFIG_FILE and
 * AWS_SHARED_CREDENTIALS_FILE. A profile can carry `endpoint_url`, or name a
 * `[services]` section that does, and the SDK sends the gateway's Bedrock
 * requests there; the env names that move these files are refused from config
 * and skill env (agents/aws-credentials.ts), and this keeps the files
 * themselves out of the file tools' reach (#14 security review).
 */
/** The homes a program the gateway starts may read per-user files under: HOME and the OS home. */
function resolveGatewayUserHomes(params: { env: NodeJS.ProcessEnv; homedir: () => string }): string[] {
  return [...new Set([params.env.HOME?.trim(), params.homedir()].filter((home): home is string => Boolean(home)))];
}

function resolveAwsSharedFileSpecs(params: {
  env: NodeJS.ProcessEnv;
  homedir: () => string;
}): InternalProtectedPathSpec[] {
  const homes = resolveGatewayUserHomes(params);
  const files = [params.env[AWS_CONFIG_FILE_ENV]?.trim(), params.env[AWS_SHARED_CREDENTIALS_FILE_ENV]?.trim()].filter(
    (file): file is string => Boolean(file),
  );
  return [
    ...homes.map((home) => treePathSpec(path.join(home, ".aws"), "AWS profiles and credentials")),
    ...files.map((file) =>
      exactPathSpec(resolveInputPath(file, process.cwd(), params.homedir), "AWS profiles and credentials"),
    ),
  ];
}

/**
 * The per-user config of the programs the gateway runs for itself (git, the
 * package managers, pip; infra/tool-config-paths.ts), under HOME and the OS
 * home and a host-set XDG_CONFIG_HOME, out of the file tools' reach as ~/.aws is.
 */
function resolveToolConfigSpecs(params: {
  env: NodeJS.ProcessEnv;
  homedir: () => string;
}): InternalProtectedPathSpec[] {
  const xdg = params.env.XDG_CONFIG_HOME?.trim();
  const { trees, files } = gatewayToolConfigPaths({
    homes: resolveGatewayUserHomes(params),
    xdgConfigHome: xdg ? path.resolve(xdg) : undefined,
  });
  const label = "tool configuration the gateway's programs read";
  return [...trees.map((tree) => treePathSpec(tree, label)), ...files.map((file) => exactPathSpec(file, label))];
}

/** `<cwd>/.env`, or null when the working directory is gone. */
function resolveWorkingDirEnvFile(): string | null {
  try {
    return path.resolve(process.cwd(), ".env");
  } catch {
    return null;
  }
}

function buildDefaultProtectedPathSpecs(params: {
  env: NodeJS.ProcessEnv;
  homedir: () => string;
}): InternalProtectedPathSpec[] {
  const stateDir = resolveStateDir(params.env, params.homedir);
  const configPaths = new Set([
    resolveCanonicalConfigPath(params.env, stateDir),
    resolveConfigPath(params.env, stateDir, params.homedir),
    ...resolveDefaultConfigCandidates(params.env, params.homedir, {
      includeFallbacksWhenExplicit: true,
    }),
  ]);
  const credentialLayout = resolveCredentialLayout({
    env: params.env,
    stateDir,
    legacyHomeDir: params.homedir(),
  });
  // The single-store provider auth store is under the config home, not the
  // state dir.
  const canonicalAuthDirs = new Set([
    path.join(params.homedir(), ".1p", "agents", "default", "agent"),
    resolveConfigHomeFile(path.join("agents", "default", "agent"), params.env, params.homedir),
  ]);
  // The environment files the runtime loads (`infra/dotenv.ts`); they hold
  // credentials such as the Fold endpoint key. The working directory's `.env`
  // too (`/app/.env` in the container, the service user's home on a host): the
  // runtime no longer reads it, but builds before the #14 security review
  // copied it into the gateway's process.env on every config read, and a host
  // rolled back to one of them still would.
  const workingDirEnvFile = resolveWorkingDirEnvFile();
  const envFiles = new Set([
    path.join(stateDir, ".env"),
    resolveConfigHomeFile(".env", params.env, params.homedir),
    ...(workingDirEnvFile ? [workingDirEnvFile] : []),
  ]);
  const rcloneHome = params.env.WORKSPACE_SYNC_RCLONE_HOME?.trim() || path.join(stateDir, "rclone");
  const rcloneConfig = params.env.RCLONE_CONFIG?.trim();
  // A full restore stages its files and journal in `.restore/` beside each root
  // it writes (`backup/restore-roots.ts`): the state dir and the config home.
  const restoreDirs = new Set([
    path.join(stateDir, ".restore"),
    resolveConfigHomeFile(".restore", params.env, params.homedir),
  ]);
  const uploadSessionsDir = resolveUploadSessionsDir();
  const explicitVaultKey = params.env.PLAYER_ONE_VAULT_KEY_FILE?.trim();
  const vaultKeyPath = explicitVaultKey
    ? resolveInputPath(explicitVaultKey, process.cwd(), params.homedir)
    : path.join(stateDir, "vault-keys", "keyring.json");

  return [
    treePathSpec(path.join(stateDir, "agents"), "agent auth and runtime stores", {
      allowAgentWorkspaceDescendants: true,
    }),
    treePathSpec(path.join(stateDir, "vault-keys"), "vault key material"),
    treePathSpec(path.join(stateDir, "identity"), "gateway identity store"),
    // Who may connect and with which scopes: paired devices and their tokens,
    // bootstrap tokens, sign-in sessions, companion renewal keys, device
    // codes, and the companion node pairings.
    treePathSpec(path.join(stateDir, "devices"), "device pairing store"),
    treePathSpec(path.join(stateDir, "nodes"), "node pairing store"),
    // The hosting registry: which workspace directory each hosted address
    // serves, and which processes start at boot.
    exactPathSpec(path.join(stateDir, "site-mounts.json"), "hosting registry"),
    ...[...envFiles].map((envFile) => exactPathSpec(envFile, "runtime environment file")),
    treePathSpec(rcloneHome, "workspace sync credentials"),
    ...(rcloneConfig
      ? [exactPathSpec(resolveInputPath(rcloneConfig, process.cwd(), params.homedir), "workspace sync credentials")]
      : []),
    ...resolveAwsSharedFileSpecs(params),
    ...resolveToolConfigSpecs(params),
    // Gateway diagnostics and V8 heap snapshots: heap dumps contain live
    // tokens and secrets from the gateway's memory and are operator-only.
    treePathSpec(resolveDiagnosticsDir(params.env, params.homedir), "gateway diagnostics and heap snapshots"),
    treePathSpec(path.join(stateDir, "config-backups"), "gateway config backups"),
    // A backup's parts and manifest before download or move, a restore's
    // uploaded parts and the files read from them, and the working copies an
    // instance export makes of every database, beside the orchestration store.
    treePathSpec(
      path.join(path.dirname(resolveOrchestrationDbPath({ stateDir })), "backups"),
      "backup parts and working files",
    ),
    ...[...restoreDirs].map((restoreDir) => treePathSpec(restoreDir, "restore staging")),
    // Uploads in progress: each session's record says where its bytes go.
    ...(uploadSessionsDir ? [treePathSpec(uploadSessionsDir, "uploads in progress")] : []),
    // The PowerPoint preview's converted PDFs and conversion work directories
    // (`workspaces/pptx-preview.ts`): gateway-only, so an agent cannot plant a
    // PDF under a deck's known key for an operator to preview, nor read one to
    // attach. The rest of `state/cache` stays writable.
    treePathSpec(path.join(stateDir, "cache", "pptx-preview"), "PowerPoint preview cache"),
    // Sharing's own state (private-repo/1p/plans/shared-documents/ D15, finding 15): a send's
    // snapshot while its transfer lives, which an agent must not swap for other
    // bytes, and the share link secret, from which every live link is derived.
    treePathSpec(path.join(stateDir, "sharing"), "sharing state: send snapshots and the link secret"),
    // The instance's A2A private key (security code review S1, 2026-10-26):
    // every roster this instance signs as a share's owner, every member
    // request it signs and every pairing trusts it. The rest of `state/a2a`
    // (the peers' pictures) stays readable.
    exactPathSpec(path.join(stateDir, A2A_IDENTITY_DIRNAME, A2A_IDENTITY_FILENAME), "A2A instance identity key"),
    treePathSpec(path.join(stateDir, "matrix", "crypto"), "Matrix crypto store"),
    treePathSpec(DEFAULT_BROKER_RUNTIME_DIR, "vault broker control and data paths"),
    ...sqlitePathSpecs(path.join(stateDir, "vault.db"), "vault database"),
    ...sqlitePathSpecs(path.join(stateDir, "providers.db"), "provider store"),
    ...sqlitePathSpecs(path.join(stateDir, "sessions.db"), "session store"),
    // The scheduler's store (`cron/store.ts`): a job's `writtenBy`, `payload.origin`
    // and `createdBy` are the gateway's to stamp, and an agent changes a job through
    // the cron tool only. The folder holds the store's backup and temp files, the
    // run logs and the watch state. A `cron.store` moved elsewhere is registered by
    // `cron/protect-store.ts`.
    treePathSpec(path.join(stateDir, "cron"), "scheduled jobs store"),
    // Updates feed cache and consent prompt state (`updates/latest-feed.ts`):
    // gateway-owned signed manifests, revision high-water mark, and snooze state.
    treePathSpec(path.join(stateDir, "updates"), "updates feed cache and consent prompt state"),
    ...sqlitePathSpecs(path.join(stateDir, "1p.db"), "gateway data store"),
    ...sqlitePathSpecs(path.join(stateDir, "routing.db"), "model routing store"),
    ...sqlitePathSpecs(path.join(stateDir, "team-chat.db"), "team chat store"),
    ...sqlitePathSpecs(resolveOrchestrationDbPath({ stateDir }), "orchestration store"),
    // The arc journal: who wrote an entry is the gateway's to say, never a file tool's.
    ...sqlitePathSpecs(resolveJournalDbFilePath({ stateDir }), "arc journal store"),
    ...sqlitePathSpecs(path.join(stateDir, "resource-monitor", "history.db"), "resource history store"),
    ...[...configPaths].flatMap((configPath) => [
      exactPathSpec(configPath, "gateway config"),
      // The backup ring, the dated and broken copies and the writer's temp
      // files beside the config hold the same tokens, some from months ago
      // (#95 review): `1p.json.bak`, `1p.json.good.<date>`,
      // `.1p.json.previous.<id>.tmp`.
      siblingsPathSpec(configPath, "gateway config backups"),
      // The agents list a files-only migration pruned from the config, which
      // can carry inline secrets such as a sandbox's SSH identity.
      exactPathSpec(path.join(path.dirname(configPath), AGENTS_BACKUP_BASENAME), "gateway config backups"),
      exactPathSpec(path.join(path.dirname(configPath), AGENTS_BACKUP_PENDING_BASENAME), "gateway config backups"),
    ]),
    // The approvals file (it follows the config home), the per-agent tool
    // settings, and the pending permission-request store (plus its `.tmp`
    // siblings). The agent records and the tool-group database are covered
    // above, by the agents tree and the orchestration store.
    permissionFileSpec(resolveExecApprovalsPath({ env: params.env, homedir: params.homedir }), "the approvals file"),
    permissionFileSpec(path.join(stateDir, "plugin-state.json"), "the tool settings"),
    permissionFileSpec(path.join(stateDir, "permission-requests-pending.json"), "the pending permission requests"),
    {
      ...siblingsPathSpec(path.join(stateDir, "permission-requests-pending.json"), "the pending permission requests"),
      reason: describePermissionChange("the pending permission requests"),
    },
    permissionFileSpec(path.join(stateDir, "take-on-cards.json"), "the waiting take-on cards"),
    {
      ...siblingsPathSpec(path.join(stateDir, "take-on-cards.json"), "the waiting take-on cards"),
      reason: describePermissionChange("the waiting take-on cards"),
    },
    ...credentialLayout.allCredentialDirs.map((credentialDir) =>
      treePathSpec(credentialDir, "gateway credential store"),
    ),
    ...[...canonicalAuthDirs].map((authDir) => treePathSpec(authDir, "provider auth store")),
    exactPathSpec(vaultKeyPath, "vault key material"),
  ];
}

/** Register a runtime-owned path once so every existing and future agent policy sees it. */
export function registerAgentProtectedPath(spec: AgentProtectedPathSpec): () => void {
  if (!spec.path.trim()) {
    throw new Error("Protected path registration requires a path");
  }
  const registration = Symbol(spec.label ?? "agent-protected-path");
  registeredProtectedPaths.set(registration, spec);
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    registeredProtectedPaths.delete(registration);
  };
}

export class AgentProtectedPathPolicy {
  readonly #env: NodeJS.ProcessEnv;
  readonly #homedir: () => string;
  readonly #baseSpecs: InternalProtectedPathSpec[];
  readonly #capabilityPaths: string[];
  #resolvedBaseSpecs?: Promise<ResolvedPathSpec[]>;
  #resolvedCapabilities?: Promise<ResolvedCapability[]>;

  constructor(options: AgentProtectedPathPolicyOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#homedir = options.homedir ?? os.homedir;
    this.#baseSpecs = [
      ...buildDefaultProtectedPathSpecs({ env: this.#env, homedir: this.#homedir }),
      ...(options.additionalProtectedPaths ?? []).map((raw) => {
        const spec = normalizeSpec(raw);
        return {
          path: spec.path,
          kind: spec.kind ?? "file",
          label: spec.label ?? "registered gateway path",
          allowCapabilityDescendants: false,
          allowAgentWorkspaceDescendants: false,
        } satisfies InternalProtectedPathSpec;
      }),
    ];
    this.#capabilityPaths = [...(options.capabilityRoots ?? [])];
  }

  async assertPath(request: AgentPathRequest, options: AgentPathCheckOptions = {}): Promise<ValidatedAgentPath> {
    const absolutePath = resolveInputPath(request.path, request.cwd ?? process.cwd(), this.#homedir);
    const resolved = await canonicalizeAbsolutePath(absolutePath);
    await this.#assertNotProtected({
      absolutePath,
      canonicalPath: resolved.canonicalPath,
      operation: request.operation,
    });
    if (resolved.exists && resolved.kind === "file" && options.allowHardlinks !== true) {
      await this.#assertNoObservedHardlink(resolved.canonicalPath, request.operation);
    }
    return {
      requestedPath: request.path,
      absolutePath,
      canonicalPath: resolved.canonicalPath,
      exists: resolved.exists,
      kind: resolved.kind,
    };
  }

  /**
   * For an operation on a folder as a whole (moving it, registering it,
   * deleting it): the folder is neither inside a protected path nor holds one.
   * A delete passes `allowHardlinks`: removing one name of a hardlinked file
   * leaves the others, so the hardlink rule has nothing to guard there.
   */
  async assertFolderHoldsNoProtectedPath(
    request: AgentPathRequest,
    options: AgentPathCheckOptions = {},
  ): Promise<ValidatedAgentPath> {
    const validated = await this.assertPath(request, options);
    for (const spec of await this.#getResolvedProtectedPathSpecs()) {
      if (
        isPathInside(validated.absolutePath, spec.lexicalPath) ||
        isPathInside(validated.canonicalPath, spec.canonicalPath)
      ) {
        throw new AgentProtectedPathError(request.operation, spec.reason);
      }
    }
    // A project's folder, or the projects folder, holds PROJECT-AGENTS.md and nothing the specs above name.
    if (
      INSTRUCTION_FILE_CHANGES.has(request.operation) &&
      holdsSharedInstructionFile(validated.canonicalPath, resolveStateDir(this.#env, this.#homedir))
    ) {
      throw new AgentProtectedPathError(request.operation, describeInstructionFolderChangeRefusal());
    }
    return validated;
  }

  async openFile(request: AgentPathRequest & { maxBytes?: number }): Promise<OpenedAgentFile> {
    const validated = await this.assertPath(request);
    const rootDir = path.parse(validated.canonicalPath).root;
    const opened = await openFileWithinRoot({
      rootDir,
      relativePath: path.relative(rootDir, validated.canonicalPath),
      rejectHardlinks: true,
    });
    try {
      await this.#assertNotProtected({
        absolutePath: validated.absolutePath,
        canonicalPath: opened.realPath,
        operation: request.operation,
      });
      if (request.maxBytes !== undefined && opened.stat.size > request.maxBytes) {
        throw new Error(`Agent file exceeds the ${request.maxBytes} byte limit`);
      }
      return { ...opened, requestedPath: request.path };
    } catch (error) {
      await opened.handle.close().catch(() => {});
      throw error;
    }
  }

  async readFile(request: AgentPathRequest & { maxBytes?: number }): Promise<Buffer> {
    const opened = await this.openFile(request);
    try {
      return await opened.handle.readFile();
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  async writeFile(
    request: AgentPathRequest & {
      data: string | Buffer;
      encoding?: BufferEncoding;
      mkdir?: boolean;
    },
  ): Promise<void> {
    const opened = await this.#openWritableFile({
      ...request,
      append: false,
      mkdir: request.mkdir,
    });
    try {
      if (!opened.createdForWrite) {
        await opened.handle.truncate(0);
      }
      if (typeof request.data === "string") {
        await opened.handle.writeFile(request.data, request.encoding ?? "utf8");
      } else {
        await opened.handle.writeFile(request.data);
      }
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  async appendFile(
    request: AgentPathRequest & {
      data: string | Buffer;
      encoding?: BufferEncoding;
      mkdir?: boolean;
      prependNewlineIfNeeded?: boolean;
    },
  ): Promise<void> {
    const opened = await this.#openWritableFile({
      ...request,
      append: true,
      mkdir: request.mkdir,
    });
    try {
      let prefix = "";
      if (
        request.prependNewlineIfNeeded === true &&
        !opened.createdForWrite &&
        opened.openedStat.size > 0 &&
        ((typeof request.data === "string" && !request.data.startsWith("\n")) ||
          (Buffer.isBuffer(request.data) && request.data.length > 0 && request.data[0] !== 0x0a))
      ) {
        const lastByte = Buffer.alloc(1);
        const { bytesRead } = await opened.handle.read(lastByte, 0, 1, opened.openedStat.size - 1);
        if (bytesRead === 1 && lastByte[0] !== 0x0a) {
          prefix = "\n";
        }
      }
      if (typeof request.data === "string") {
        await opened.handle.appendFile(`${prefix}${request.data}`, request.encoding ?? "utf8");
      } else {
        const payload = prefix ? Buffer.concat([Buffer.from(prefix, "utf8"), request.data]) : request.data;
        await opened.handle.appendFile(payload);
      }
    } finally {
      await opened.handle.close().catch(() => {});
    }
  }

  async mkdir(request: AgentPathRequest & { recursive?: boolean }): Promise<void> {
    const validated = await this.assertPath(request);
    await fs.mkdir(validated.canonicalPath, { recursive: request.recursive ?? true });
    await this.assertPath({ ...request, path: validated.canonicalPath });
  }

  async prepareParent(request: AgentPathRequest): Promise<PreparedAgentParent> {
    const validated = await this.assertPath(request);
    const requestedStat = await fs.lstat(validated.absolutePath);
    const preserveFinalSymlink = requestedStat.isSymbolicLink();
    const targetPath = preserveFinalSymlink ? validated.absolutePath : validated.canonicalPath;
    if (requestedStat.isFile() && requestedStat.nlink > 1) {
      throw new AgentProtectedPathError(request.operation, "hardlinked files are not allowed");
    }

    const parentInput = path.dirname(targetPath);
    const parent = await this.assertPath({
      path: parentInput,
      operation: request.operation,
    });
    const flags =
      fsConstants.O_RDONLY | (process.platform === "win32" ? 0 : fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
    const handle = await fs.open(parent.canonicalPath, flags);
    try {
      const parentRealPath = await resolveOpenedFileRealPathForHandle(handle, parent.canonicalPath);
      await this.#assertNotProtected({
        absolutePath: parent.absolutePath,
        canonicalPath: parentRealPath,
        operation: request.operation,
      });
      const pinnedTargetPath = path.join(parentRealPath, path.basename(targetPath));
      const targetStat = await fs.lstat(pinnedTargetPath);
      if (!sameFileIdentity(requestedStat, targetStat)) {
        throw new AgentProtectedPathError(request.operation, "path changed during validation");
      }
      if (targetStat.isFile() && targetStat.nlink > 1) {
        throw new AgentProtectedPathError(request.operation, "hardlinked files are not allowed");
      }
      return {
        handle,
        parentRealPath,
        targetPath: pinnedTargetPath,
        mutationPath: process.platform === "win32" ? validated.absolutePath : pinnedTargetPath,
        targetStat,
      };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
  }

  async remove(request: AgentPathRequest & { recursive?: boolean; force?: boolean }): Promise<void> {
    const prepared = await this.prepareParent(request);
    try {
      const [parentHandleStat, parentPathStat, targetStat] = await Promise.all([
        prepared.handle.stat(),
        fs.stat(prepared.parentRealPath),
        fs.lstat(prepared.targetPath),
      ]);
      if (!sameFileIdentity(parentHandleStat, parentPathStat)) {
        throw new AgentProtectedPathError(request.operation, "parent changed during validation");
      }
      if (!sameFileIdentity(prepared.targetStat, targetStat)) {
        throw new AgentProtectedPathError(request.operation, "path changed during validation");
      }
      if (targetStat.isFile() && targetStat.nlink > 1) {
        throw new AgentProtectedPathError(request.operation, "hardlinked files are not allowed");
      }
      if (request.recursive === undefined && request.force === undefined) {
        await fs.rm(prepared.mutationPath);
      } else {
        await fs.rm(prepared.mutationPath, {
          recursive: request.recursive ?? false,
          force: request.force ?? false,
        });
      }
    } finally {
      await prepared.handle.close().catch(() => {});
    }
  }

  async copyFile(params: {
    sourcePath: string;
    destinationPath: string;
    cwd?: string;
    maxBytes?: number;
    mkdir?: boolean;
  }): Promise<void> {
    const source = await this.openFile({
      path: params.sourcePath,
      cwd: params.cwd,
      operation: "copy",
      maxBytes: params.maxBytes,
    });
    try {
      const data = await source.handle.readFile();
      await this.writeFile({
        path: params.destinationPath,
        cwd: params.cwd,
        operation: "copy",
        data,
        mkdir: params.mkdir,
      });
    } finally {
      await source.handle.close().catch(() => {});
    }
  }

  async #openWritableFile(params: AgentPathRequest & { append: boolean; mkdir?: boolean }) {
    const validated = await this.assertPath(params);
    const rootDir = path.parse(validated.canonicalPath).root;
    const opened = await openWritableFileWithinRoot({
      rootDir,
      relativePath: path.relative(rootDir, validated.canonicalPath),
      mkdir: params.mkdir,
      truncateExisting: false,
      append: params.append,
    });
    try {
      await this.#assertNotProtected({
        absolutePath: validated.absolutePath,
        canonicalPath: opened.openedRealPath,
        operation: params.operation,
      });
      await this.#assertNoObservedHardlink(opened.openedRealPath, params.operation);
      return opened;
    } catch (error) {
      await opened.handle.close().catch(() => {});
      if (opened.createdForWrite) {
        await this.#removeCreatedFileIfUnchanged(opened.openedRealPath, opened.openedStat);
      }
      throw error;
    }
  }

  async #removeCreatedFileIfUnchanged(filePath: string, openedStat: Stats): Promise<void> {
    try {
      const current = await fs.lstat(filePath);
      if (sameFileIdentity(openedStat, current)) {
        await fs.rm(filePath, { force: true });
      }
    } catch (error) {
      if (!isNotFoundPathError(error)) {
        throw error;
      }
    }
  }

  async #assertNoObservedHardlink(canonicalPath: string, operation: AgentFileOperation): Promise<void> {
    let stat: Stats;
    try {
      stat = await fs.stat(canonicalPath);
    } catch (error) {
      if (isNotFoundPathError(error)) {
        return;
      }
      throw error;
    }
    if (stat.isFile() && stat.nlink > 1) {
      throw new AgentProtectedPathError(operation, "hardlinked files are not allowed");
    }
  }

  async #assertNotProtected(params: {
    absolutePath: string;
    canonicalPath: string;
    operation: AgentFileOperation;
  }): Promise<void> {
    if (INSTRUCTION_FILE_CHANGES.has(params.operation)) {
      // The real file, after `..`, links and case: a file of the same name anywhere else is an ordinary file.
      const stateDir = resolveStateDir(this.#env, this.#homedir);
      const file =
        sharedInstructionFileAt(params.canonicalPath, stateDir) ??
        sharedInstructionFileAt(params.absolutePath, stateDir);
      if (file) {
        throw new AgentProtectedPathError(params.operation, describeInstructionFileChangeRefusal(file.fileName));
      }
    }
    const [specs, capabilities] = await Promise.all([
      this.#getResolvedProtectedPathSpecs(),
      this.#getResolvedCapabilities(),
    ]);
    for (const spec of specs) {
      const lexicalBlocked = pathMatchesSpec(params.absolutePath, spec.lexicalPath, spec.kind);
      if (
        lexicalBlocked &&
        !this.#hasProtectedPathException({
          targetPath: params.absolutePath,
          protectedPath: spec.lexicalPath,
          spec,
          capabilities: capabilities.map((capability) => capability.lexicalPath),
        })
      ) {
        throw new AgentProtectedPathError(params.operation, spec.reason);
      }

      const canonicalBlocked = pathMatchesSpec(params.canonicalPath, spec.canonicalPath, spec.kind);
      if (
        canonicalBlocked &&
        !this.#hasProtectedPathException({
          targetPath: params.canonicalPath,
          protectedPath: spec.canonicalPath,
          spec,
          capabilities: capabilities.map((capability) => capability.canonicalPath),
        })
      ) {
        throw new AgentProtectedPathError(params.operation, spec.reason);
      }
    }
  }

  #hasProtectedPathException(params: {
    targetPath: string;
    protectedPath: string;
    spec: ResolvedPathSpec;
    capabilities: string[];
  }): boolean {
    if (
      params.spec.allowAgentWorkspaceDescendants &&
      isAgentWorkspaceDescendant(params.protectedPath, params.targetPath)
    ) {
      return true;
    }
    if (!params.spec.allowCapabilityDescendants || params.spec.kind !== "tree") {
      return false;
    }
    return params.capabilities.some(
      (capabilityPath) =>
        isStrictDescendant(params.protectedPath, capabilityPath) && isPathInside(capabilityPath, params.targetPath),
    );
  }

  async #getResolvedProtectedPathSpecs(): Promise<ResolvedPathSpec[]> {
    this.#resolvedBaseSpecs ??= Promise.all(this.#baseSpecs.map((spec) => this.#resolveProtectedPathSpec(spec)));
    const registered = await Promise.all(
      [...registeredProtectedPaths.values()].map((raw) => {
        const spec = normalizeSpec(raw);
        return this.#resolveProtectedPathSpec({
          path: spec.path,
          kind: spec.kind ?? "file",
          label: spec.label ?? "registered gateway path",
          allowCapabilityDescendants: false,
          allowAgentWorkspaceDescendants: false,
        });
      }),
    );
    return [...(await this.#resolvedBaseSpecs), ...registered];
  }

  async #resolveProtectedPathSpec(spec: InternalProtectedPathSpec): Promise<ResolvedPathSpec> {
    const lexicalPath = resolveInputPath(spec.path, process.cwd(), this.#homedir);
    const resolved = await canonicalizeAbsolutePath(lexicalPath);
    return { ...spec, lexicalPath, canonicalPath: resolved.canonicalPath };
  }

  async #getResolvedCapabilities(): Promise<ResolvedCapability[]> {
    this.#resolvedCapabilities ??= Promise.all(
      this.#capabilityPaths.map(async (capabilityPath) => {
        const lexicalPath = resolveInputPath(capabilityPath, process.cwd(), this.#homedir);
        const resolved = await canonicalizeAbsolutePath(lexicalPath);
        return { lexicalPath, canonicalPath: resolved.canonicalPath };
      }),
    );
    return await this.#resolvedCapabilities;
  }
}

export function createAgentProtectedPathPolicy(
  options: AgentProtectedPathPolicyOptions = {},
): AgentProtectedPathPolicy {
  return new AgentProtectedPathPolicy(options);
}

/** How long the kept default policy answers before it is built again. */
const KEPT_POLICY_MAX_AGE_MS = 60_000;
/** On globalThis, so the plugin loader's second copy of this module keeps the same one. */
const KEPT_POLICY_SLOT = Symbol.for("player-one.agent-protected-path.kept-policy");

type KeptPolicy = { policy: AgentProtectedPathPolicy; builtAtMs: number };

/**
 * The default policy, kept for a minute, for a caller that checks on every
 * request (a hosted asset, a file a peer downloads). Building one resolves
 * every protected store on disk (about 17 ms, against under 1 ms for a check
 * on a built one). Stores registered after it was built are still seen: the
 * policy reads the registrations on every check.
 */
export function keptAgentProtectedPathPolicy(): AgentProtectedPathPolicy {
  const slots = globalThis as unknown as Record<symbol, KeptPolicy | undefined>;
  const now = Date.now();
  const kept = slots[KEPT_POLICY_SLOT];
  if (kept && now - kept.builtAtMs >= 0 && now - kept.builtAtMs < KEPT_POLICY_MAX_AGE_MS) {
    return kept.policy;
  }
  const policy = createAgentProtectedPathPolicy();
  slots[KEPT_POLICY_SLOT] = { policy, builtAtMs: now };
  return policy;
}

/**
 * Build the kept policy afresh on its next use: after a check that could not
 * resolve the stores (so a fault is not kept for a minute), and in tests that
 * change where the stores are.
 */
export function dropKeptAgentProtectedPathPolicy(): void {
  delete (globalThis as unknown as Record<symbol, KeptPolicy | undefined>)[KEPT_POLICY_SLOT];
}
