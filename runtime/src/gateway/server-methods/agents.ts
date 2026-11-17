import fs from "node:fs/promises";
import path from "node:path";
import { isImportedAgentEntry } from "../../agents/agent-name.js";
import { readAgentPictureParam, setAgentPictureFromBytes } from "../../agents/agent-picture-param.js";
import { describeRemovalFailures, removeAgentRecord } from "../../agents/agent-record/remove.js";
import { settleNewAgentRecord } from "../../agents/agent-record/settle.js";
import { listAgentIds, resolveAgentDir, resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { workspaceFileSaveRefusal } from "../../agents/always-on-workspace-files.js";
import { systemAgentRefusal } from "../../agents/policy/system-agents.js";
import { trashAgentData } from "../../agents/registry/trash-agent-data.js";
import {
  DEFAULT_AGENTS_FILENAME,
  DEFAULT_BOOTSTRAP_FILENAME,
  DEFAULT_SENTRY_FILENAME,
  DEFAULT_MEMORY_ALT_FILENAME,
  DEFAULT_MEMORY_FILENAME,
  ensureAgentWorkspace,
  isWorkspaceSetupCompleted,
} from "../../agents/workspace.js";
import {
  applyAgentConfig,
  findAgentEntryIndex,
  listAgentEntries,
  pruneAgentConfig,
} from "../../commands/agents.config.js";
import { type PlayerOneConfig, isConfigWriteConflictError, loadConfig } from "../../config/config.js";
import { mutateConfigFile, SKIP_WRITE } from "../../config/mutate.js";
import { resolveSessionTranscriptsDirForAgent } from "../../config/sessions/paths.js";
import { checkAgentCardEmoji } from "../../flowdown/runtime/agent-card-emoji.js";
import { agentCardNameFromText } from "../../flowdown/runtime/agent-card-names.js";
import { ensureAgentCard, renameAgentCard } from "../../flowdown/runtime/agent-card.js";
import { sameFileIdentity } from "../../infra/file-identity.js";
import { SafeOpenError, readLocalFileSafely, writeFileWithinRoot } from "../../infra/fs-safe.js";
import { assertNoPathAliasEscape } from "../../infra/path-alias-guards.js";
import { isNotFoundPathError } from "../../infra/path-guards.js";
import { INSTRUCTION_FILE_TOO_LARGE } from "../../instructions/prompt-limit.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { ENGRAM_AGENT_ID } from "../../projects/types.js";
import { DEFAULT_AGENT_ID, normalizeAgentId } from "../../routing/session-key.js";
import { textFromUnknown } from "../../shared/unknown-text.js";
import { resolveUserPath } from "../../utils.js";
import { ensureAgentWorkspaces } from "../../workspaces/manager.js";
import { endWorkOfRemovedAgent } from "../chat-work-end.js";
import {
  ErrorCodes,
  errorShape,
  formatValidationErrors,
  validateAgentsCreateParams,
  validateAgentsDeleteParams,
  validateAgentsFilesGetParams,
  validateAgentsFilesListParams,
  validateAgentsFilesSetParams,
  validateAgentsListParams,
  validateAgentsUpdateParams,
} from "../protocol/index.js";
import { listAgentsForGateway } from "../session-utils.js";
import { CONFIG_WRITE_CONFLICT_MESSAGE } from "./config-write-conflict.js";
import type { GatewayRequestHandlers, RespondFn } from "./types.js";

const log = createSubsystemLogger("agents");

// No USER.md: what an agent knows about the operator is on the operator's
// contact card (`contacts.update`), and an agent's files never list, read or
// write one (operator ruling, 2026-09-23).
const BOOTSTRAP_FILE_NAMES = [DEFAULT_AGENTS_FILENAME, DEFAULT_SENTRY_FILENAME, DEFAULT_BOOTSTRAP_FILENAME] as const;
const BOOTSTRAP_FILE_NAMES_POST_ONBOARDING = BOOTSTRAP_FILE_NAMES.filter((name) => name !== DEFAULT_BOOTSTRAP_FILENAME);
// `CONFIG_WRITE_CONFLICT_MESSAGE` is said only when the mutation could not be
// applied: `mutateConfigFile` has already re-read and re-applied it as often as
// it will. It moved to its own module when `skills.update` joined the handlers
// that say it (#664); the reasoning for the wording is there.
//
// What these writers call themselves in the `Config overwrite:` and
// `agent-files:` journal lines. Typed RPC paths read `writer=unlabelled` until
// #664 because the baseline read carried no label, so an unexpected agent-file
// change could be attributed only by log adjacency -- which has now named the
// wrong code three times.
const AGENTS_CREATE_WRITER_LABEL = "gateway/agents.create";
const AGENTS_DELETE_WRITER_LABEL = "gateway/agents.delete";
const AGENTS_UPDATE_WRITER_LABEL = "gateway/agents.update";

/**
 * Apply an agent mutation to the fresh config under the config lock
 * (`mutateConfigFile`), and answer the call when it cannot be applied.
 *
 * WHY A MUTATION. These handlers used to read a write baseline, derive the
 * candidate from `loadConfig()` and write against the baseline. Any writer that
 * committed in between made them refuse ("another process was writing the
 * config"), and inside that writer's runtime refresh, when `loadConfig()` still
 * returned the config from before its commit, the write passed the
 * compare-and-swap and silently put the old value back over the other writer's
 * change (2026-10-02, `config-writers.stale-runtime-snapshot.test.ts`). The
 * mutator reads the file under the lock, so neither can happen; a writer outside
 * the lock that changes the same key is still refused, by `mutateConfigFile`.
 *
 * "written" when the change is on disk -- including a commit whose runtime
 * refresh or lock finalisation failed afterwards (`persisted`), which delete
 * must treat as its commit point so the trash runs exactly once. "skipped" when
 * the mutator decided there was nothing to do on the fresh read. "refused" when
 * the conflict has been answered.
 */
async function mutateAgentConfigOrRespond(
  mutator: (config: PlayerOneConfig) => true | typeof SKIP_WRITE,
  opts: { label: string; agentFileDeleteIds?: readonly string[]; agentFileReviveIds?: readonly string[] },
  respond: RespondFn,
): Promise<"written" | "skipped" | "refused"> {
  try {
    const outcome = await mutateConfigFile((fresh) => mutator(fresh as PlayerOneConfig), {
      label: opts.label,
      agentFileDeleteIds: opts.agentFileDeleteIds,
      agentFileReviveIds: opts.agentFileReviveIds,
    });
    return outcome === SKIP_WRITE ? "skipped" : "written";
  } catch (error) {
    if ((error as { persisted?: unknown } | null)?.persisted === true) {
      return "written";
    }
    if (!isConfigWriteConflictError(error)) {
      throw error;
    }
    respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, CONFIG_WRITE_CONFLICT_MESSAGE));
    return "refused";
  }
}

/**
 * Put `next` over the fresh config the mutator was handed. `applyAgentConfig`
 * and `pruneAgentConfig` return every key of the config they were given (the
 * keys they change replaced), so this is exactly their change.
 */
function adoptConfig(fresh: PlayerOneConfig, next: PlayerOneConfig): void {
  Object.assign(fresh, next);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a directory only if it is empty. Used for a parent that
 * `mkdir(..., {recursive:true})` created on our behalf: if anything else has
 * since put something in it, leaving it is the correct outcome.
 */
async function removeIfEmpty(target: string): Promise<void> {
  try {
    await fs.rmdir(target);
  } catch {
    // Not empty, not there, or not ours to remove.
  }
}

/** Best effort: a failed cleanup must not turn a refused create into a throw. */
async function removeIfPresent(target: string): Promise<void> {
  try {
    await fs.rm(target, { recursive: true, force: true });
  } catch {
    // The write already failed and has been responded to; nothing here can
    // improve the caller's outcome, and throwing would replace a clear refusal
    // with an unrelated error.
  }
}

const agentsHandlerDeps = {
  isWorkspaceSetupCompleted,
  readLocalFileSafely,
  resolveAgentWorkspaceFilePath,
  writeFileWithinRoot,
};

export const __testing = {
  setDepsForTests(
    overrides: Partial<{
      isWorkspaceSetupCompleted: typeof isWorkspaceSetupCompleted;
      readLocalFileSafely: typeof readLocalFileSafely;
      resolveAgentWorkspaceFilePath: typeof resolveAgentWorkspaceFilePath;
      writeFileWithinRoot: typeof writeFileWithinRoot;
    }>,
  ) {
    Object.assign(agentsHandlerDeps, overrides);
  },
  resetDepsForTests() {
    agentsHandlerDeps.isWorkspaceSetupCompleted = isWorkspaceSetupCompleted;
    agentsHandlerDeps.readLocalFileSafely = readLocalFileSafely;
    agentsHandlerDeps.resolveAgentWorkspaceFilePath = resolveAgentWorkspaceFilePath;
    agentsHandlerDeps.writeFileWithinRoot = writeFileWithinRoot;
  },
};

const MEMORY_FILE_NAMES = [DEFAULT_MEMORY_FILENAME, DEFAULT_MEMORY_ALT_FILENAME] as const;

const ALLOWED_FILE_NAMES = new Set<string>([...BOOTSTRAP_FILE_NAMES, ...MEMORY_FILE_NAMES]);

function resolveAgentWorkspaceFileOrRespondError(
  params: Record<string, unknown>,
  respond: RespondFn,
): {
  cfg: ReturnType<typeof loadConfig>;
  agentId: string;
  workspaceDir: string;
  name: string;
} | null {
  const cfg = loadConfig();
  const rawAgentId = params.agentId;
  const agentId = resolveAgentIdOrError(
    typeof rawAgentId === "string" || typeof rawAgentId === "number" ? String(rawAgentId) : "",
    cfg,
  );
  if (!agentId) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown agent id"));
    return null;
  }
  const rawName = params.name;
  const name = (typeof rawName === "string" || typeof rawName === "number" ? String(rawName) : "").trim();
  if (!ALLOWED_FILE_NAMES.has(name)) {
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unsupported file "${name}"`));
    return null;
  }
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  return { cfg, agentId, workspaceDir, name };
}

type FileMeta = {
  size: number;
  updatedAtMs: number;
};

type ResolvedAgentWorkspaceFilePath =
  | {
      kind: "ready";
      requestPath: string;
      ioPath: string;
      workspaceReal: string;
    }
  | {
      kind: "missing";
      requestPath: string;
      ioPath: string;
      workspaceReal: string;
    }
  | {
      kind: "invalid";
      requestPath: string;
      reason: string;
    };

type ResolvedWorkspaceFilePath = Exclude<ResolvedAgentWorkspaceFilePath, { kind: "invalid" }>;

function resolveNotFoundWorkspaceFilePathResult(params: {
  error: unknown;
  allowMissing: boolean;
  requestPath: string;
  ioPath: string;
  workspaceReal: string;
}): Extract<ResolvedAgentWorkspaceFilePath, { kind: "missing" | "invalid" }> | undefined {
  if (!isNotFoundPathError(params.error)) {
    return undefined;
  }
  if (params.allowMissing) {
    return {
      kind: "missing",
      requestPath: params.requestPath,
      ioPath: params.ioPath,
      workspaceReal: params.workspaceReal,
    };
  }
  return { kind: "invalid", requestPath: params.requestPath, reason: "file not found" };
}

function resolveWorkspaceFilePathResultOrThrow(params: {
  error: unknown;
  allowMissing: boolean;
  requestPath: string;
  ioPath: string;
  workspaceReal: string;
}): Extract<ResolvedAgentWorkspaceFilePath, { kind: "missing" | "invalid" }> {
  const notFoundResult = resolveNotFoundWorkspaceFilePathResult(params);
  if (notFoundResult) {
    return notFoundResult;
  }
  throw params.error;
}

async function resolveWorkspaceRealPath(workspaceDir: string): Promise<string> {
  try {
    return await fs.realpath(workspaceDir);
  } catch {
    return path.resolve(workspaceDir);
  }
}

async function resolveAgentWorkspaceFilePath(params: {
  workspaceDir: string;
  name: string;
  allowMissing: boolean;
}): Promise<ResolvedAgentWorkspaceFilePath> {
  const requestPath = path.join(params.workspaceDir, params.name);
  const workspaceReal = await resolveWorkspaceRealPath(params.workspaceDir);
  const candidatePath = path.resolve(workspaceReal, params.name);

  try {
    await assertNoPathAliasEscape({
      absolutePath: candidatePath,
      rootPath: workspaceReal,
      boundaryLabel: "workspace root",
    });
  } catch (error) {
    return {
      kind: "invalid",
      requestPath,
      reason: error instanceof Error ? error.message : "path escapes workspace root",
    };
  }

  const notFoundContext = {
    allowMissing: params.allowMissing,
    requestPath,
    workspaceReal,
  } as const;

  let candidateLstat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    candidateLstat = await fs.lstat(candidatePath);
  } catch (err) {
    return resolveWorkspaceFilePathResultOrThrow({
      error: err,
      ...notFoundContext,
      ioPath: candidatePath,
    });
  }

  if (candidateLstat.isSymbolicLink()) {
    let targetReal: string;
    try {
      targetReal = await fs.realpath(candidatePath);
    } catch (err) {
      return resolveWorkspaceFilePathResultOrThrow({
        error: err,
        ...notFoundContext,
        ioPath: candidatePath,
      });
    }
    let targetStat: Awaited<ReturnType<typeof fs.stat>>;
    try {
      targetStat = await fs.stat(targetReal);
    } catch (err) {
      return resolveWorkspaceFilePathResultOrThrow({
        error: err,
        ...notFoundContext,
        ioPath: targetReal,
      });
    }
    if (!targetStat.isFile()) {
      return { kind: "invalid", requestPath, reason: "path is not a regular file" };
    }
    if (targetStat.nlink > 1) {
      return { kind: "invalid", requestPath, reason: "hardlinked file path not allowed" };
    }
    return { kind: "ready", requestPath, ioPath: targetReal, workspaceReal };
  }

  if (!candidateLstat.isFile()) {
    return { kind: "invalid", requestPath, reason: "path is not a regular file" };
  }
  if (candidateLstat.nlink > 1) {
    return { kind: "invalid", requestPath, reason: "hardlinked file path not allowed" };
  }

  const targetReal = await fs.realpath(candidatePath).catch(() => candidatePath);
  return { kind: "ready", requestPath, ioPath: targetReal, workspaceReal };
}

async function statFileSafely(filePath: string): Promise<FileMeta | null> {
  try {
    const [stat, lstat] = await Promise.all([fs.stat(filePath), fs.lstat(filePath)]);
    if (lstat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    if (stat.nlink > 1) {
      return null;
    }
    if (!sameFileIdentity(stat, lstat)) {
      return null;
    }
    return {
      size: stat.size,
      updatedAtMs: Math.floor(stat.mtimeMs),
    };
  } catch {
    return null;
  }
}

async function listAgentFiles(workspaceDir: string, options?: { hideBootstrap?: boolean }) {
  const files: Array<{
    name: string;
    path: string;
    missing: boolean;
    size?: number;
    updatedAtMs?: number;
  }> = [];

  const bootstrapFileNames = options?.hideBootstrap ? BOOTSTRAP_FILE_NAMES_POST_ONBOARDING : BOOTSTRAP_FILE_NAMES;
  for (const name of bootstrapFileNames) {
    const resolved = await resolveAgentWorkspaceFilePath({
      workspaceDir,
      name,
      allowMissing: true,
    });
    const filePath = resolved.requestPath;
    const meta =
      resolved.kind === "ready" ? await statFileSafely(resolved.ioPath) : resolved.kind === "missing" ? null : null;
    if (meta) {
      files.push({
        name,
        path: filePath,
        missing: false,
        size: meta.size,
        updatedAtMs: meta.updatedAtMs,
      });
    } else {
      files.push({ name, path: filePath, missing: true });
    }
  }

  const primaryResolved = await resolveAgentWorkspaceFilePath({
    workspaceDir,
    name: DEFAULT_MEMORY_FILENAME,
    allowMissing: true,
  });
  const primaryMeta = primaryResolved.kind === "ready" ? await statFileSafely(primaryResolved.ioPath) : null;
  if (primaryMeta) {
    files.push({
      name: DEFAULT_MEMORY_FILENAME,
      path: primaryResolved.requestPath,
      missing: false,
      size: primaryMeta.size,
      updatedAtMs: primaryMeta.updatedAtMs,
    });
  } else {
    const altMemoryResolved = await resolveAgentWorkspaceFilePath({
      workspaceDir,
      name: DEFAULT_MEMORY_ALT_FILENAME,
      allowMissing: true,
    });
    const altMeta = altMemoryResolved.kind === "ready" ? await statFileSafely(altMemoryResolved.ioPath) : null;
    if (altMeta) {
      files.push({
        name: DEFAULT_MEMORY_ALT_FILENAME,
        path: altMemoryResolved.requestPath,
        missing: false,
        size: altMeta.size,
        updatedAtMs: altMeta.updatedAtMs,
      });
    } else {
      files.push({
        name: DEFAULT_MEMORY_FILENAME,
        path: primaryResolved.requestPath,
        missing: true,
      });
    }
  }

  return files;
}

function resolveAgentIdOrError(agentIdRaw: string, cfg: ReturnType<typeof loadConfig>) {
  const agentId = normalizeAgentId(agentIdRaw);
  const allowed = new Set(listAgentIds(cfg));
  if (!allowed.has(agentId)) {
    return null;
  }
  return agentId;
}

function resolveOptionalStringParam(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function respondInvalidMethodParams(
  respond: RespondFn,
  method: string,
  errors: Parameters<typeof formatValidationErrors>[0],
): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params: ${formatValidationErrors(errors)}`),
  );
}

function isConfiguredAgent(cfg: ReturnType<typeof loadConfig>, agentId: string): boolean {
  return findAgentEntryIndex(listAgentEntries(cfg), agentId) >= 0;
}

function respondAgentNotFound(respond: RespondFn, agentId: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `agent "${agentId}" not found`));
}

function respondWorkspaceFileInvalid(respond: RespondFn, name: string, reason: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unsafe workspace file "${name}" (${reason})`));
}

async function resolveWorkspaceFilePathOrRespond(params: {
  respond: RespondFn;
  workspaceDir: string;
  name: string;
}): Promise<ResolvedWorkspaceFilePath | undefined> {
  const resolvedPath = await agentsHandlerDeps.resolveAgentWorkspaceFilePath({
    workspaceDir: params.workspaceDir,
    name: params.name,
    allowMissing: true,
  });
  if (resolvedPath.kind === "invalid") {
    respondWorkspaceFileInvalid(params.respond, params.name, resolvedPath.reason);
    return undefined;
  }
  return resolvedPath;
}

function respondWorkspaceFileUnsafe(respond: RespondFn, name: string): void {
  respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `unsafe workspace file "${name}"`));
}

function respondWorkspaceFileMissing(params: {
  respond: RespondFn;
  agentId: string;
  workspaceDir: string;
  name: string;
  filePath: string;
}): void {
  params.respond(
    true,
    {
      agentId: params.agentId,
      workspace: params.workspaceDir,
      file: { name: params.name, path: params.filePath, missing: true },
    },
    undefined,
  );
}

export const agentsHandlers: GatewayRequestHandlers = {
  "agents.list": ({ params, respond }) => {
    if (!validateAgentsListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agents.list params: ${formatValidationErrors(validateAgentsListParams.errors)}`,
        ),
      );
      return;
    }

    const cfg = loadConfig();
    const result = listAgentsForGateway(cfg);
    respond(true, result, undefined);
  },
  "agents.create": async ({ params, respond }) => {
    if (!validateAgentsCreateParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agents.create params: ${formatValidationErrors(validateAgentsCreateParams.errors)}`,
        ),
      );
      return;
    }

    const rawName = (params.name ?? "").trim();
    const agentId = normalizeAgentId(rawName);
    if (agentId === DEFAULT_AGENT_ID || agentId === ENGRAM_AGENT_ID) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `"${agentId}" is reserved`));
      return;
    }

    // A quick answer for the common case, from the live view. The mutation
    // below asks again on the fresh config under the lock, which is the answer
    // that counts: a create of the same id can land in between.
    const cfg = loadConfig();
    if (findAgentEntryIndex(listAgentEntries(cfg), agentId) >= 0) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `agent "${agentId}" already exists`));
      return;
    }

    const workspaceDir = resolveUserPath((params.workspace ?? "").trim());
    // One emoji, as the card holds it, refused before anything is made.
    const emojiCheck = checkAgentCardEmoji(resolveOptionalStringParam(params.emoji) ?? null);
    if (!emojiCheck.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, emojiCheck.message));
      return;
    }
    const avatar = resolveOptionalStringParam(params.avatar);

    // Ensure workspace & transcripts exist BEFORE writing config so a failure
    // here does not leave a broken config entry behind.
    const skipBootstrap = Boolean(cfg.agents?.defaults?.skipBootstrap);
    // Note what we are about to create, so a refused write can leave the
    // filesystem as it found it (#572). Only what THIS call created is removed:
    // `workspace` may point at a folder the operator already had, and deleting
    // that on a lost race would be far worse than the orphan it fixes.
    // The transcripts path resolves to `<state>/agents/<id>/sessions`, and
    // `mkdir(..., {recursive:true})` creates the PARENT too -- so removing only
    // the leaf leaves `<id>` behind, which is the very directory the count is
    // of. Caught on mai at 78 -> 79 with four green unit tests behind it: every
    // one asserted a call I made rather than the state I claimed (#572).
    //
    // The parent is taken from the path we actually created rather than from a
    // second resolver, so the two cannot disagree, and it is removed with
    // `rmdir` rather than a recursive delete: that succeeds only if it is
    // empty, which is the whole safety argument. If anything else has put a
    // file there in the meantime, it stays.
    const transcriptsDir = resolveSessionTranscriptsDirForAgent(agentId);
    const agentHomeDir = path.dirname(transcriptsDir);
    const agentHomeExisted = await pathExists(agentHomeDir);
    const workspaceExisted = await pathExists(workspaceDir);

    await ensureAgentWorkspace({ dir: workspaceDir, ensureBootstrapFiles: !skipBootstrap, agentId });
    await fs.mkdir(transcriptsDir, { recursive: true });

    const undoDirectories = async () => {
      await removeIfPresent(transcriptsDir);
      if (!agentHomeExisted) {
        await removeIfEmpty(agentHomeDir);
      }
      if (!workspaceExisted) {
        await removeIfPresent(workspaceDir);
      }
    };

    // The picture it names, read now (a file it names is in the workspace
    // just ensured) so a refusal makes no agent; it goes on the card after the
    // commit.
    const picture = avatar ? await readAgentPictureParam(avatar, workspaceDir) : undefined;
    if (picture && !picture.ok) {
      await undoDirectories();
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, picture.message));
      return;
    }

    // The entry is built on the fresh config under the lock. agentDir is
    // resolved against the config being persisted, so later resolutions cannot
    // disagree about the agent's directory. The name, emoji and picture go on
    // the agent's contact card, after the commit.
    let outcome: Awaited<ReturnType<typeof mutateAgentConfigOrRespond>>;
    try {
      outcome = await mutateAgentConfigOrRespond(
        (fresh) => {
          if (findAgentEntryIndex(listAgentEntries(fresh), agentId) >= 0) {
            return SKIP_WRITE;
          }
          const named = applyAgentConfig(fresh, { agentId, workspace: workspaceDir });
          adoptConfig(fresh, applyAgentConfig(named, { agentId, agentDir: resolveAgentDir(named, agentId) }));
          return true;
        },
        { label: AGENTS_CREATE_WRITER_LABEL, agentFileReviveIds: [agentId] },
        respond,
      );
    } catch (error) {
      // Any failed write, not only a refusal: a thrown one (a bad disk, an
      // unwritable config path) left the same litter and took the same fix.
      await undoDirectories();
      throw error;
    }
    if (outcome === "refused") {
      // The directories go first on purpose -- a failure creating them must not
      // leave a config entry pointing at nothing -- so the fix for the other
      // direction is to undo, not to reorder.
      await undoDirectories();
      return;
    }
    if (outcome === "skipped") {
      // A create of the same id committed between the check above and the
      // lock. Its directories are the same paths as these (the transcripts are
      // per id), so nothing is undone: the agent that exists owns them now.
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `agent "${agentId}" already exists`));
      return;
    }

    // The `workspaces` row, through the owner boot uses for every configured
    // agent, so `getAgentWorkspaceIdSync` answers for this one now and not
    // after the next gateway start. Until then the tool factories that read it
    // and the A2A transfer destination saw an agent with no workspace, and
    // files sent to it answered `destination_unavailable`.
    //
    // AFTER the commit, never beside the directories above: a write that loses
    // returns before this line, so there is no row for `undoDirectories` to
    // take back, and the owner may ADOPT a row the operator already had at this
    // path, which no undo here could restore. Before the response, so a caller
    // acting on `ok` finds the workspace. A failure is said and not thrown: the
    // agent is committed, a throw would refuse a create that a retry can only
    // answer "already exists", and boot registers what this could not.
    // A new agent nobody chose a profile for: what an earlier agent of this id
    // left is cleared and its guessed profile row is written now
    // (agents/agent-record/settle.ts).
    await settleNewAgentRecord(agentId);

    // Its name, emoji and picture, on its own contact card. After the commit
    // for the same reason as the workspace row below: a write that lost made
    // no agent to name.
    try {
      ensureAgentCard({ agentId, name: rawName, emoji: emojiCheck.emoji });
    } catch (error) {
      log.warn(
        `agents.create: contact card failed for ${agentId}; it shows its id until renamed: ${textFromUnknown(error)}`,
      );
    }
    if (picture?.ok) {
      const placed = await setAgentPictureFromBytes({ agentId, bytes: picture.bytes });
      if (!placed.ok) {
        log.warn(`agents.create: picture not set for ${agentId}: ${placed.error}`);
      }
    }

    try {
      await ensureAgentWorkspaces([{ id: agentId, name: rawName, workspace: workspaceDir }]);
    } catch (error) {
      log.warn(
        `agents.create: workspace registration failed for ${agentId}; the next gateway start registers it: ${textFromUnknown(error)}`,
      );
    }

    respond(true, { ok: true, agentId, name: rawName, workspace: workspaceDir }, undefined);
  },
  "agents.update": async ({ params, respond }) => {
    if (!validateAgentsUpdateParams(params)) {
      respondInvalidMethodParams(respond, "agents.update", validateAgentsUpdateParams.errors);
      return;
    }

    // A quick answer from the live view; the mutation asks again on the fresh
    // config under the lock.
    const cfg = loadConfig();
    const agentId = normalizeAgentId(params.agentId ?? "");
    if (!isConfiguredAgent(cfg, agentId)) {
      respondAgentNotFound(respond, agentId);
      return;
    }

    if (
      agentId === ENGRAM_AGENT_ID &&
      (params.name !== undefined ||
        params.workspace !== undefined ||
        params.model !== undefined ||
        params.avatar !== undefined)
    ) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `"${ENGRAM_AGENT_ID}" is a reserved system agent; configure only its Model Router rule`,
        ),
      );
      return;
    }

    const workspaceDir =
      typeof params.workspace === "string" && params.workspace.trim()
        ? resolveUserPath(params.workspace.trim())
        : undefined;

    const model = resolveOptionalStringParam(params.model);
    const avatar = resolveOptionalStringParam(params.avatar);
    const name = typeof params.name === "string" ? agentCardNameFromText(params.name) : undefined;
    // A picture it names goes on the agent's contact card, read before
    // anything changes so a refusal changes nothing.
    const picture = avatar ? await readAgentPictureParam(avatar, resolveAgentWorkspaceDir(cfg, agentId)) : undefined;
    if (picture && !picture.ok) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, picture.message));
      return;
    }
    // A rename is the agent's contact card's, the one home of every agent's
    // name, local or imported (`flowdown/runtime/agent-card.ts`).
    if (name) {
      const entries = listAgentEntries(cfg);
      const imported = isImportedAgentEntry(entries[findAgentEntryIndex(entries, agentId)]);
      renameAgentCard({ agentId, name, kind: imported ? "external" : "team" });
    }
    if (picture?.ok) {
      const placed = await setAgentPictureFromBytes({ agentId, bytes: picture.bytes });
      if (!placed.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, placed.message));
        return;
      }
    }

    let skipBootstrap = false;
    const outcome = await mutateAgentConfigOrRespond(
      (fresh) => {
        if (!isConfiguredAgent(fresh, agentId)) {
          return SKIP_WRITE;
        }
        const next = applyAgentConfig(fresh, {
          agentId,
          ...(workspaceDir ? { workspace: workspaceDir } : {}),
          ...(model ? { model } : {}),
        });
        skipBootstrap = Boolean(next.agents?.defaults?.skipBootstrap);
        adoptConfig(fresh, next);
        return true;
      },
      { label: AGENTS_UPDATE_WRITER_LABEL },
      respond,
    );
    if (outcome === "refused") {
      return;
    }
    if (outcome === "skipped") {
      // Deleted between the check above and the lock.
      respondAgentNotFound(respond, agentId);
      return;
    }

    if (workspaceDir) {
      await ensureAgentWorkspace({ dir: workspaceDir, ensureBootstrapFiles: !skipBootstrap, agentId });
    }

    respond(true, { ok: true, agentId }, undefined);
  },
  "agents.delete": async ({ params, respond }) => {
    if (!validateAgentsDeleteParams(params)) {
      respondInvalidMethodParams(respond, "agents.delete", validateAgentsDeleteParams.errors);
      return;
    }

    const agentId = normalizeAgentId(params.agentId ?? "");
    if (agentId === DEFAULT_AGENT_ID) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `"${agentId}" cannot be deleted`));
      return;
    }
    const systemRefusal = systemAgentRefusal(agentId, "delete");
    if (systemRefusal) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, systemRefusal.message, { details: { code: systemRefusal.error } }),
      );
      return;
    }

    // A quick answer from the live view; the mutation asks again on the fresh
    // config under the lock, and the paths the trash moves are read there too.
    const cfg = loadConfig();
    if (!isConfiguredAgent(cfg, agentId)) {
      respondAgentNotFound(respond, agentId);
      return;
    }

    const deleteFiles = typeof params.deleteFiles === "boolean" ? params.deleteFiles : true;
    let workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    let agentDir = resolveAgentDir(cfg, agentId);
    const sessionsDir = resolveSessionTranscriptsDirForAgent(agentId);

    let removedBindings = 0;
    const outcome = await mutateAgentConfigOrRespond(
      (fresh) => {
        if (!isConfiguredAgent(fresh, agentId)) {
          return SKIP_WRITE;
        }
        workspaceDir = resolveAgentWorkspaceDir(fresh, agentId);
        agentDir = resolveAgentDir(fresh, agentId);
        const pruned = pruneAgentConfig(fresh, agentId);
        removedBindings = pruned.removedBindings;
        adoptConfig(fresh, pruned.config);
        return true;
      },
      { label: AGENTS_DELETE_WRITER_LABEL, agentFileDeleteIds: [agentId] },
      respond,
    );
    if (outcome === "refused") {
      return;
    }
    if (outcome === "skipped") {
      // Deleted by someone else between the check above and the lock.
      respondAgentNotFound(respond, agentId);
      return;
    }

    // Its chats are gone, so what they have running ends, as a stop ends it: a
    // harness its chats started, its processes and key files, and the seat keys
    // made for the agent. Best effort, and never in the way of the delete.
    await endWorkOfRemovedAgent(agentId);

    // Everything stored about the agent goes with it, files kept or not,
    // through the one removal every delete shares (`removeAgentRecord`): its
    // workspace row, which a re-created agent of the same id found and kept
    // (D10), its project memberships, which kept a project listing and
    // counting it (#875), its tags and applied updates, its profile row, and
    // its entries in plugin-state.json. After the prune, which is what defines
    // the delete; a place that could not be removed is said and not thrown,
    // because the agent is already gone and a retry could only answer
    // "not found". The opener, not its result: an open that throws costs only
    // the places that are in that store.
    const notRemoved = describeRemovalFailures(await removeAgentRecord(agentId, { store: getOrchestrationDb }));
    if (notRemoved) {
      log.warn(`agents.delete: not everything stored about ${agentId} was removed: ${notRemoved}`);
    }

    let trashed: Awaited<ReturnType<typeof trashAgentData>> | undefined;
    if (deleteFiles) {
      // One implementation, shared with the CLI command and the teardown core:
      // both the workspace and the agent's state directory move into
      // `<state>/.trash`, and the deletion tombstone stays where its reader
      // looks for it. `agentDir` is `<state>/agents/<id>/agent` by default --
      // one level BELOW the state directory -- so trashing it on its own left
      // the agent directory standing with the tombstone inside it.
      trashed = await trashAgentData({ agentId, workspaceDir, extraDirs: [agentDir, sessionsDir] });
    }

    // The agent is gone either way; what the trash could not take is said,
    // not swallowed (0.3.245 shakedown: a clean `ok` over a standing workspace).
    respond(
      true,
      {
        ok: true,
        agentId,
        removedBindings,
        ...(trashed
          ? {
              trashed: { trashBase: trashed.trashBase, moved: trashed.moved, failed: trashed.failed },
              ...(trashed.failed.length > 0
                ? { warning: `${trashed.failed.length} path(s) could not be moved into the trash; see trashed.failed` }
                : {}),
            }
          : {}),
      },
      undefined,
    );
  },
  "agents.files.list": async ({ params, respond }) => {
    if (!validateAgentsFilesListParams(params)) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `invalid agents.files.list params: ${formatValidationErrors(validateAgentsFilesListParams.errors)}`,
        ),
      );
      return;
    }
    const cfg = loadConfig();
    const agentId = resolveAgentIdOrError(params.agentId ?? "", cfg);
    if (!agentId) {
      respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "unknown agent id"));
      return;
    }
    const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
    let hideBootstrap = false;
    try {
      hideBootstrap = await agentsHandlerDeps.isWorkspaceSetupCompleted(workspaceDir);
    } catch {
      // Fall back to showing BOOTSTRAP if workspace state cannot be read.
    }
    const files = await listAgentFiles(workspaceDir, { hideBootstrap });
    respond(true, { agentId, workspace: workspaceDir, files }, undefined);
  },
  "agents.files.get": async ({ params, respond }) => {
    if (!validateAgentsFilesGetParams(params)) {
      respondInvalidMethodParams(respond, "agents.files.get", validateAgentsFilesGetParams.errors);
      return;
    }
    const resolved = resolveAgentWorkspaceFileOrRespondError(params, respond);
    if (!resolved) {
      return;
    }
    const { agentId, workspaceDir, name } = resolved;
    const filePath = path.join(workspaceDir, name);
    const resolvedPath = await resolveWorkspaceFilePathOrRespond({
      respond,
      workspaceDir,
      name,
    });
    if (!resolvedPath) {
      return;
    }
    if (resolvedPath.kind === "missing") {
      respondWorkspaceFileMissing({ respond, agentId, workspaceDir, name, filePath });
      return;
    }
    let safeRead: Awaited<ReturnType<typeof readLocalFileSafely>>;
    try {
      safeRead = await agentsHandlerDeps.readLocalFileSafely({ filePath: resolvedPath.ioPath });
    } catch (err) {
      if (err instanceof SafeOpenError && err.code === "not-found") {
        respondWorkspaceFileMissing({ respond, agentId, workspaceDir, name, filePath });
        return;
      }
      respondWorkspaceFileUnsafe(respond, name);
      return;
    }
    respond(
      true,
      {
        agentId,
        workspace: workspaceDir,
        file: {
          name,
          path: filePath,
          missing: false,
          size: safeRead.stat.size,
          updatedAtMs: Math.floor(safeRead.stat.mtimeMs),
          content: safeRead.buffer.toString("utf-8"),
        },
      },
      undefined,
    );
  },
  "agents.files.set": async ({ params, respond }) => {
    if (!validateAgentsFilesSetParams(params)) {
      respondInvalidMethodParams(respond, "agents.files.set", validateAgentsFilesSetParams.errors);
      return;
    }
    if (normalizeAgentId(params.agentId) === ENGRAM_AGENT_ID) {
      respond(
        false,
        undefined,
        errorShape(
          ErrorCodes.INVALID_REQUEST,
          `"${ENGRAM_AGENT_ID}" is a reserved system agent; its workspace files cannot be changed`,
        ),
      );
      return;
    }
    const resolved = resolveAgentWorkspaceFileOrRespondError(params, respond);
    if (!resolved) {
      return;
    }
    const { agentId, workspaceDir, name } = resolved;
    await fs.mkdir(workspaceDir, { recursive: true });
    const filePath = path.join(workspaceDir, name);
    const resolvedPath = await resolveWorkspaceFilePathOrRespond({
      respond,
      workspaceDir,
      name,
    });
    if (!resolvedPath) {
      return;
    }
    const content = params.content ?? "";
    // An always-on file over the limit is refused, not written: whoever saved
    // it reads what to cut (operator decision of 2026-09-25).
    const tooLarge = workspaceFileSaveRefusal(name, () => content);
    if (tooLarge) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, tooLarge, { details: { code: INSTRUCTION_FILE_TOO_LARGE } }),
      );
      return;
    }
    const relativeWritePath = path.relative(resolvedPath.workspaceReal, resolvedPath.ioPath);
    if (!relativeWritePath || relativeWritePath.startsWith("..") || path.isAbsolute(relativeWritePath)) {
      respondWorkspaceFileUnsafe(respond, name);
      return;
    }
    try {
      await agentsHandlerDeps.writeFileWithinRoot({
        rootDir: resolvedPath.workspaceReal,
        relativePath: relativeWritePath,
        data: content,
        encoding: "utf8",
      });
    } catch {
      respondWorkspaceFileUnsafe(respond, name);
      return;
    }
    const meta = await statFileSafely(resolvedPath.ioPath);
    respond(
      true,
      {
        ok: true,
        agentId,
        workspace: workspaceDir,
        file: {
          name,
          path: filePath,
          missing: false,
          size: meta?.size,
          updatedAtMs: meta?.updatedAtMs,
          content,
        },
      },
      undefined,
    );
  },
};
