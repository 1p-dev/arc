/**
 * `workspaces/tools.ts`, split by responsibility (chunk 08). Bodies are
 * verbatim from the module that moved; `tools.ts` re-exports these so no
 * consumer and no seam entry changed.
 */

import { lstatSync, realpathSync } from "fs";
import * as path from "path";
import { isAgentJailed } from "../../agents/policy/local-resource-principal.js";
import {
  FORCE_DISABLED_FILES,
  PROMPT_CONFIG_FILENAME,
  STANDARD_BOOTSTRAP_FILES,
} from "../../agents/prompt-config/config.js";
import { resolveSessionProjectWorkspace } from "../../agents/session-project-workspace.js";
import { WORKSPACE_SKILL_ROOTS } from "../../agents/skills/workspace-skill-roots.js";
import { LEGACY_SENTRY_FILENAME } from "../../agents/workspace.js";
import { isAgentWriteOnlyWorkspaceFile } from "../../canon/agent-write-only-workspace-files.js";
import { isSamePath, isWithin } from "../../canon/paths.js";
import {
  describeInstructionFileChangeRefusal,
  describeInstructionFolderChangeRefusal,
} from "../../canon/permission-requests-instructions.js";
import { resolveStateDir } from "../../config/paths.js";
import { getFlowdownCompileDispatch } from "../../flowdown/compile-dispatch-registry.js";
import { holdsSharedInstructionFile, sharedInstructionFileAt } from "../../instructions/locations.js";
import { getJob, getJobIdForSession } from "../../jobs/store/jobs.js";
import type { Workspace, WorkspaceRef } from "../../orchestration/types.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { KeyedAsyncQueue } from "../../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import {
  type AccessibleWorkspace,
  isPathWithinWorkspace,
  requireWorkspaceBasePathAccess,
  requireWorkspaceFileAccess,
  type WorkspaceAccessRequirement,
  type WorkspaceCallerContext,
} from "../access.js";
import {
  getWorkspaceProtection,
  matchProtectedEntry,
  normaliseRelativePath,
  protectedEntryFor,
  resolveWorkspacePath,
  workspaceRelativeTarget,
} from "../files.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Selecting the guarded commit path makes every mutation revalidate physical
 * containment and reject linked path components immediately before the write. */
export function revalidateWorkspaceCommit(): void {}

/**
 * Scope key for consecutive-rewrite tracking. Sessions are the unit an agent
 * loops within; fall back to the agent when a call has no session.
 */
export function rewriteScope(context: WorkspaceCallerContext): string {
  return context.sessionKey ?? context.agentId ?? "unscoped";
}

/**
 * WHICH WORKSPACE A TOOL ACTS ON. One rule, one home, every workspace tool.
 *
 * The three file tools used to disagree. `workspace_write_file` inferred the
 * workspace from the session's project (#615), `workspace_edit_file` inferred
 * it too but refused with a different sentence, and `workspace_list_files` and
 * `workspace_delete_file` never inferred at all: they handed an empty id
 * straight to the access layer, which answered with whatever a blank id
 * produces. So an agent in a project session could write a file and then not
 * be able to list the directory it had just written into.
 *
 * The rule: a named workspaceId always wins; otherwise the session's project
 * workspace, when the session has one; otherwise the agent's own workspace,
 * where a chat with no project (or in the Default project) already keeps its
 * work (exec's directory and media writes resolve there too,
 * agents/session-project-workspace.ts); otherwise a refusal, in the same words
 * whichever tool asked. The operator, 2026-10-14: a writer agent in a chat with
 * no project was refused a save and had to find a workspace itself.
 *
 * A delete never guesses: with no workspaceId and no project it refuses, and
 * the refusal names the agent's own workspace and its id, so the retry is one
 * step. A file deleted from the wrong workspace costs too much for a default.
 */
export const WORKSPACE_ID_REQUIRED_CODE = "missing_workspace_id";

export const WORKSPACE_ID_REQUIRED_MESSAGE =
  "workspaceId is required: this session has no project workspace or agent workspace to infer one from. Use workspace_list to find the workspace UUID.";

export type ResolvedToolWorkspaceId =
  | {
      ok: true;
      workspaceId: string;
      /** Where the id came from: the call, the session's project, or the agent's own workspace as the last default. */
      from: "named" | "project" | "agent";
      /** The workspace's name, when it was the agent's own (for the result's note). */
      workspaceName?: string;
    }
  | { ok: false; code: typeof WORKSPACE_ID_REQUIRED_CODE; message: string };

/** The calling agent: the call's own id, else the one its session key names. */
function callerAgentId(context: WorkspaceCallerContext): string {
  return context.agentId?.trim() || /^agent:([^:]+):/.exec(context.sessionKey ?? "")?.[1] || "";
}

/** The calling agent's own workspace (`kind = 'agent'`), or null. The agent comes from the call, else from its session key. */
function ownAgentWorkspace(context: WorkspaceCallerContext): { id: string; name: string } | null {
  const agentId = callerAgentId(context);
  if (!agentId) {
    return null;
  }
  try {
    const row = getOrchestrationDb()
      .prepare("SELECT id, name FROM workspaces WHERE agentId = ? AND kind = 'agent' LIMIT 1")
      .get(agentId) as { id?: string; name?: string } | undefined;
    return row?.id ? { id: row.id, name: row.name || row.id } : null;
  } catch {
    return null;
  }
}

export function resolveToolWorkspaceId(
  rawWorkspaceId: unknown,
  context: WorkspaceCallerContext,
  options: { destructive?: boolean } = {},
): ResolvedToolWorkspaceId {
  const named = typeof rawWorkspaceId === "string" ? rawWorkspaceId.trim() : "";
  if (named) {
    return { ok: true, workspaceId: named, from: "named" };
  }
  const inferred = resolveSessionProjectWorkspace(context.sessionKey ?? "")?.workspaceId;
  if (inferred) {
    return { ok: true, workspaceId: inferred, from: "project" };
  }
  const own = ownAgentWorkspace(context);
  if (own && options.destructive) {
    return {
      ok: false,
      code: WORKSPACE_ID_REQUIRED_CODE,
      message: `workspaceId is required to delete: this chat has no project, and a delete never guesses. Your own workspace is "${own.name}", workspaceId ${own.id}; pass that id to delete the file in it, or the id of the workspace the file is in.`,
    };
  }
  if (own) {
    return { ok: true, workspaceId: own.id, from: "agent", workspaceName: own.name };
  }
  return { ok: false, code: WORKSPACE_ID_REQUIRED_CODE, message: WORKSPACE_ID_REQUIRED_MESSAGE };
}

/** What a result says when the agent's own workspace was the default: where the file is, and how to put it elsewhere. */
export function ownWorkspaceNote(chosen: ResolvedToolWorkspaceId): string | null {
  return chosen.ok && chosen.from === "agent"
    ? `No workspaceId was given and this chat has no project, so this used your own workspace "${chosen.workspaceName ?? chosen.workspaceId}" (workspaceId ${chosen.workspaceId}). Pass workspaceId to use another.`
    : null;
}

/**
 * The file-level ACL for a tool call, asked about both names a path has.
 *
 * As spelt, because that is the contract agents have always had: the ACL reads
 * a leading slash as the host's, so `/tmp/report.md` and `/etc/hosts` answer
 * `invalid_workspace_path` rather than landing at, or reading, a file of that
 * name inside the workspace.
 *
 * As written, because the writer reads the same leading slash as the
 * workspace's own root: `/<root>/engram/x.md` is a file nested under the root
 * to the writer, and an authority decision about one file followed by a write
 * to another is the defect every guard here was moved off. Both must pass, so
 * the call is refused whenever either reading would refuse it. The two differ
 * only for a leading slash (and a backslash on Windows), so every other path
 * is asked once.
 */
async function requireToolFileAccess(
  workspaceId: string,
  basePath: string | undefined,
  relativePath: string,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
): Promise<AccessibleWorkspace> {
  const asSpelt = await requireWorkspaceFileAccess(workspaceId, basePath, relativePath, context, requirement);
  const asWritten = normaliseRelativePath(relativePath);
  if (asWritten === (relativePath || ".")) {
    return asSpelt;
  }
  return requireWorkspaceFileAccess(workspaceId, basePath, asWritten, context, requirement);
}

export async function resolveAccessibleRef(
  workspaceId: string,
  basePath: string | undefined,
  context: WorkspaceCallerContext,
  requirement: WorkspaceAccessRequirement,
  relativePath?: string,
): Promise<{
  workspaceId: string;
  workspaceRoot: string;
  basePath?: string;
  entitlement?: "workspace" | "job" | "memory";
  /** The record the access check already read, so a guard need not read it again. */
  workspace: Workspace;
  ref: WorkspaceRef;
}> {
  const access =
    relativePath !== undefined
      ? await requireToolFileAccess(workspaceId, basePath, relativePath, context, requirement)
      : await requireWorkspaceBasePathAccess(workspaceId, basePath, context, requirement);
  const uri = access.basePath ? path.join(access.workspace.localPath, access.basePath) : access.workspace.localPath;
  if (access.basePath) {
    let current = path.resolve(access.workspace.localPath);
    try {
      for (const segment of access.basePath.split("/")) {
        current = path.join(current, segment);
        if (lstatSync(current).isSymbolicLink()) {
          throw new Error("workspace_base_path_symlink_not_allowed");
        }
      }
      const workspaceReal = realpathSync(access.workspace.localPath);
      const baseReal = realpathSync(uri);
      if (!isPathWithinWorkspace(workspaceReal, baseReal)) {
        throw new Error("workspace_base_path_outside");
      }
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "workspace_base_path_symlink_not_allowed" || error.message === "workspace_base_path_outside")
      ) {
        throw error;
      }
      throw new Error("workspace_base_path_unreadable", { cause: error });
    }
  }
  return {
    workspaceId: access.workspace.id,
    workspaceRoot: access.workspace.localPath,
    basePath: access.basePath,
    entitlement: access.entitlement,
    workspace: access.workspace,
    ref: { provider: "local", uri },
  };
}

/**
 * Per-file mutex: serialises concurrent read-modify-write cycles on the same
 * workspace file so two agents writing the same path do not stomp each other.
 * Shared by workspace_edit_file and workspace_write_file, because a write and
 * an edit racing on one file must wait for each other, not just two edits.
 *
 * This used to be a hand-rolled copy of the primitive, carrying a comment that
 * it was inlined "because the plugin deploys as a separate bundle and cannot
 * import from the runtime package". That stopped being true when the tools
 * became runtime code, so it now uses the one implementation everything else
 * uses. The behaviour it has to keep is pinned either side of the collapse by
 * platform-tests/unit/workspace-file-lock-key.test.ts.
 *
 * Held on the process rather than in module scope. The plugin reaches these
 * tools through `player-one/plugin-sdk/player-one-workspaces`, which the plugin loader
 * evaluates in its own module graph, so a module-scoped queue would be two
 * queues: two callers would each take "the" lock, both read the same bytes,
 * and the second write would discard the first. Nothing throws when that
 * happens -- the file is simply missing an edit -- which is why it is a symbol
 * on the shared singleton rather than a comment asking people to be careful.
 */
export const workspaceFileLock = resolveGlobalSingleton(
  Symbol.for("player-one.workspaces.file-lock"),
  () => new KeyedAsyncQueue(),
);

/**
 * Exported for the lock's own tests. NOT on the plugin-sdk seam: the lock is
 * in-process, so a second holder in another module graph would be a second
 * lock, and the parity test asserts this name never crosses.
 *
 * The keys are sorted and de-duplicated before they are taken. Sorting is what
 * stops two opposite `workspace_move_file` calls deadlocking on each other,
 * and the dedupe is what stops a move whose source and destination resolve to
 * one path waiting for itself. Neither shows up as a failure if it regresses:
 * the call hangs.
 */
export async function withWorkspaceFileLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].toSorted();
  const lockAt = (index: number): Promise<T> =>
    index >= unique.length ? fn() : workspaceFileLock.enqueue(unique[index], () => lockAt(index + 1));
  return lockAt(0);
}

// Canonical lock key for a workspace file. resolveAccessibleRef has already folded the
// basePath into ref.uri and the access guard resolves slug/UUID aliases to one
// localPath, so the resolver collapses every basePath/path split that points
// at the same physical file onto a single key. It is the writer's resolver and
// not a bare path.resolve, which keyed `/<root>/a.md` on one file while the
// write landed on another.
export function lockKeyFor(ref: WorkspaceRef, relPath: string): string {
  return resolveWorkspacePath(ref, relPath).abs;
}

export async function flowdownCompilePlanLockMessage(
  context: WorkspaceCallerContext,
  /**
   * `subtree` marks a target that takes everything under it (a recursive
   * delete). Without it the lock only sees a call aimed AT plan.md, and a tree
   * delete one level up would carry the compiler's bound context away with it.
   */
  targets: Array<{ ref: WorkspaceRef; relPath: string; subtree?: boolean }>,
): Promise<string | null> {
  if (!context.sessionKey) {
    return null;
  }
  const jobId = getJobIdForSession(context.sessionKey);
  if (!jobId) {
    return null;
  }
  const job = await getJob(jobId);
  if (job?.team.config.workflow?.kind !== "flowdown-compile") {
    return null;
  }
  const dispatch = getFlowdownCompileDispatch(jobId, "compiler");
  if (!dispatch?.planHash) {
    return null;
  }
  const workspace = job.workspaces.find((candidate) => candidate.provider === "local" && Boolean(candidate.uri));
  if (!workspace?.uri) {
    return null;
  }
  const planPath = path.resolve(workspace.uri, workspace.path ?? "", "plan.md");
  const hitsPlan = targets.some((target) => {
    const resolved = resolveWorkspacePath(target.ref, target.relPath).abs;
    // Two routes to one file. The job's workspace uri and the caller's ref can
    // be different spellings of the same directory -- `~/.1p` is a
    // symlink onto `~/.1p` on every migrated host -- and a `===` plus a
    // `startsWith` calls them different files, which is the shape that stopped
    // the runtime booting on deploy 93. The canon API folds the spellings.
    // `isWithin` is true for the target itself as well, so the subtree arm only
    // ever widens the first one.
    return isSamePath(resolved, planPath) || (target.subtree === true && isWithin(resolved, planPath));
  });
  if (!hitsPlan) {
    return null;
  }
  // Naming only the lock left the last caller to work out the unlock for
  // itself, and it guessed wrong twice. Say which call re-seals the job.
  return "The Flowdown plan.md is locked because it is the compiler's bound context. Record completion and test evidence in the typed task result. A changed decision needs a re-sealed workflow, not an edit here: the build chat re-runs flowdown_check_capabilities and passes the fresh workflow to job_provide_input (while the job is awaiting operator input) or to job_run with supersedeActiveStage: true (once it is not).";
}

// ---------------------------------------------------------------------------
// Structural-path guard -- one refusal, shared by every mutating file tool
// ---------------------------------------------------------------------------

/**
 * The mutating verbs the guard answers for. `write` and `edit` reach only the
 * immutable entries; `delete`, `rename` and `move` reach the whole protection
 * list.
 */
export type WorkspaceMutationVerb = "write" | "edit" | "delete" | "move";

const VERB_WORDING: Record<WorkspaceMutationVerb, string> = {
  write: "written",
  edit: "edited",
  delete: "deleted",
  move: "moved or renamed",
};

/**
 * Refuse a mutation of a structural Workspace path, or answer `null`.
 *
 * The 0.3.198 shakedown of tenant-1a2b3c4e destroyed a real `AGENTS.md` through
 * `workspace_write_file` and then `workspace_delete_file` (finding N9). Both
 * calls were accepted, and the runtime logged neither. The protection list
 * existed; the callers never asked it. Only `deleteTree` did, so the promise
 * `workspace_delete_file` makes in its own description -- "structural files
 * (AGENTS.md, engram/ and the rest) are refused" -- was true of one branch of
 * one tool.
 *
 * Every mutating tool asks here now, before it takes a lock or touches disk.
 *
 * The path is resolved against the caller's ref and then made relative to the
 * WORKSPACE root, not string-joined: a protection list is matched by name, and
 * `flows/../AGENTS.md` is `AGENTS.md`. That is also what keeps a job-scoped
 * call honest -- `basePath: "jobs/2026/..."` with `path: "AGENTS.md"` names a
 * file inside the job folder, which is ordinary content and stays writable.
 *
 * The memory exemption: `save_memory` tells ordinary agents to file notes with
 * `workspace_write_file`, and a legacy Memory Space keeps its inbox at
 * `engram/inbox` (`memory-spaces/baseline.ts`). A Space bound at a Workspace
 * root therefore writes `engram/...` legitimately, every day. `entitlement`
 * says so: the access layer sets `"memory"` when the resolved target falls
 * inside a registered Memory root. Writes and edits there are allowed --
 * deletes, renames and moves are not, because nothing hands an ordinary agent
 * a reason to remove memory files, and Engram maintains its own tree through
 * its own tools. `AGENTS.md` is never exempt.
 *
 * The jail's arm: when `caller` is a jailed agent, the owner-maintained files
 * (`jailOwnerMaintainedRefusal`) are refused too, on every verb and with no
 * memory exemption. It lives here so it reads the same name as the rest.
 *
 * THROWS `invalid_workspace_path` for a path that leaves `resolved.ref`, from
 * the resolver it shares with the writer, and whatever else that resolver or
 * the protection lookup throws. It does not catch them, because no answer it
 * could return would be the honest one: `null` lets the operation run and a
 * refusal names the wrong reason. Every caller must treat a throw as a
 * refusal. The workspace tools call it inside the `try` that turns any error
 * into a failed result, and `a2a/files/transfer-storage.ts` refuses the
 * publish.
 */
export function structuralPathRefusal(args: {
  resolved: {
    workspaceId: string;
    workspaceRoot: string;
    entitlement?: "workspace" | "job" | "memory";
    workspace: Workspace;
    ref: WorkspaceRef;
  };
  relPath: string;
  verb: WorkspaceMutationVerb;
  toolName: string;
  /**
   * The calling agent, for the jail's arm. An agent tool passes its context; a
   * caller with no agent behind it (an A2A landing) leaves it out.
   */
  caller?: WorkspaceCallerContext;
}): { code: string; message: string } | null {
  const { resolved, relPath, verb, toolName, caller } = args;
  // The name the operation will touch, from the writer's own resolver, measured
  // from the WORKSPACE root. Two earlier versions of this line each read a name
  // the writer never would. Folding a backslash on every platform refused
  // `engram\x.txt` as `engram/x.txt` on POSIX, where the write puts that one
  // file at the root (0.3.212 shakedown, abnormality 1). A bare `path.resolve`
  // read `/<root>/AGENTS.md` as the root's AGENTS.md while the writer nested
  // it. Both failed closed. The jail's gate, which used to sit in each tool and
  // read the raw string, failed open (2026-10-15).
  const workspaceRelative = workspaceRelativeTarget(resolved.workspaceRoot, resolved.ref, relPath);
  if (!workspaceRelative) {
    // The root is refused by each tool in its own words; this guard is about
    // what is inside it.
    return null;
  }
  const shared = sharedInstructionFileRefusal(path.resolve(resolved.workspaceRoot, workspaceRelative), verb);
  if (shared) {
    return shared;
  }
  if (caller && callerIsJailed(caller)) {
    const jailed = jailOwnerMaintainedRefusal(workspaceRelative, verb);
    if (jailed) {
      console.warn(
        `[workspace-guard] ${toolName} refused: owner-maintained path "${workspaceRelative}" for jailed agent ${callerAgentId(caller)} in workspace ${resolved.workspaceId}`,
      );
      return jailed;
    }
  }
  const protection = getWorkspaceProtection(resolved.workspace);
  const mutatesContent = verb === "write" || verb === "edit";
  const entry = mutatesContent
    ? matchProtectedEntry(protection.immutablePaths, workspaceRelative)
    : protectedEntryFor(protection, workspaceRelative);
  if (!entry) {
    return null;
  }
  if (mutatesContent && resolved.entitlement === "memory" && normaliseEntry(entry) !== "agents.md") {
    return null;
  }
  console.warn(
    `[workspace-guard] ${toolName} refused: structural path "${workspaceRelative}" (${entry}) in workspace ${resolved.workspaceId}`,
  );
  const subject =
    normaliseEntry(workspaceRelative) === normaliseEntry(entry)
      ? `"${workspaceRelative}" is a protected structural file of this Workspace`
      : `"${workspaceRelative}" is inside "${entry}", a protected structural tree of this Workspace,`;
  return {
    code: "protected_path",
    message: `${subject} and cannot be ${VERB_WORDING[verb]}. ${remedyFor(entry)}`,
  };
}

/**
 * The shared instruction files where they really are (`instructions/locations.ts`): a Workspace that reaches the
 * state dir, such as a project's content folder registered as one, holds them, and an agent changes them only on
 * the operator's yes (Frank, 22 Nov 2026). A file of the same name anywhere else, a repository's own
 * `PROJECT-AGENTS.md`, is an ordinary file.
 */
function sharedInstructionFileRefusal(
  target: string,
  verb: WorkspaceMutationVerb,
): { code: string; message: string } | null {
  const stateDir = resolveStateDir();
  const file = sharedInstructionFileAt(target, stateDir);
  if (file) {
    return { code: "shared_instruction_file", message: `${describeInstructionFileChangeRefusal(file.fileName)}.` };
  }
  if ((verb === "delete" || verb === "move") && holdsSharedInstructionFile(target, stateDir)) {
    return { code: "shared_instruction_file", message: `Refused: ${describeInstructionFolderChangeRefusal()}.` };
  }
  return null;
}

function normaliseEntry(entry: string): string {
  return entry.trim().toLowerCase();
}

/**
 * Whether the caller is a jailed agent, by its own id or, failing that, the
 * agent its session key names. Fails CLOSED: the gate this replaces caught an
 * error from the check and let the write through, which left the
 * owner-maintained files guarded only when nothing went wrong.
 *
 * Exported for `workspace_write_file`, whose `source_path` a jailed caller is
 * refused outright.
 */
export function callerIsJailed(caller: WorkspaceCallerContext): boolean {
  const agentId = callerAgentId(caller);
  if (!agentId) {
    return false;
  }
  try {
    return isAgentJailed(agentId, { sessionKey: caller.sessionKey });
  } catch {
    return true;
  }
}

type JailOwnerMaintained = {
  /** Files at the workspace root, lower-cased. */
  files: ReadonlySet<string>;
  /** Trees from the workspace root, lower-cased and split into segments: the root of each and everything under it. */
  trees: readonly (readonly string[])[];
};

let jailOwnerMaintained: JailOwnerMaintained | undefined;

/**
 * What a jailed agent's owner maintains in a workspace, from the modules that
 * own the names, so a file the prompt starts loading is covered the day it
 * does rather than the day somebody remembers this list.
 *
 * Files: every bootstrap file the prompt can load (`STANDARD_BOOTSTRAP_FILES`
 * less the force-disabled ones, which never load): AGENTS.md, ROLE.md,
 * BOOTSTRAP.md, ONBOARDING.md, SENTRY.md, MEMORY.md and memory.md today. The
 * legacy HEARTBEAT.md, which the sentry runner still reads when SENTRY.md is
 * absent. And prompt-config.json, which chooses among them and names the force-loaded
 * skills. Trees: KNOWLEDGE/ and the workspace's own skill roots, skills/ and
 * .agents/skills/, which load into the agent's skill list.
 *
 * Built on first use rather than at import, so a test that doubles the prompt
 * config module without these names still loads this one.
 */
function jailOwnerMaintainedNames(): JailOwnerMaintained {
  jailOwnerMaintained ??= {
    files: new Set(
      [
        ...STANDARD_BOOTSTRAP_FILES.filter((name) => !FORCE_DISABLED_FILES.includes(name)),
        LEGACY_SENTRY_FILENAME,
        PROMPT_CONFIG_FILENAME,
      ].map((name) => name.toLowerCase()),
    ),
    trees: ["KNOWLEDGE", ...WORKSPACE_SKILL_ROOTS].map((tree) => tree.toLowerCase().split("/")),
  };
  return jailOwnerMaintained;
}

/**
 * What a JAILED agent may not change in a workspace, whatever the verb: the
 * files and trees that shape its prompt and its skills, which its owner
 * maintains (with `sandbox_agent_edit`), and the canon's agent-write-only
 * files, the notebook `suggestion_record` wrote before suggestions became rows
 * (2026-10-20), protected for as long as a copy is left in a workspace.
 *
 * Decided on the workspace-root-relative name the operation touches. The gate
 * this replaces read the caller's string with one `./` stripped, so
 * `x/../ROLE.md`, `.//ROLE.md`, `ROLE.md/.`, `x/../KNOWLEDGE/a.md`,
 * `SUGGESTIONS.md/.` and `{basePath: "KNOWLEDGE", path: "a.md"}` all wrote the
 * file it existed to protect. It also ran on write and edit only, so a jailed
 * agent could delete or move the same files. Case-insensitive, because a
 * case-insensitive mount opens `role.md` as `ROLE.md`.
 *
 * A path that CONTAINS a tree is refused as well as one inside it: a recursive
 * delete of `.agents` removes `.agents/skills`, and a folder moved onto an
 * absent `.agents` creates it.
 */
/** True when every segment of `prefix` matches the start of `segments`. Both are one resolver's root-relative names. */
function isSegmentPrefix(prefix: readonly string[], segments: readonly string[]): boolean {
  return prefix.length <= segments.length && prefix.every((segment, index) => segments[index] === segment);
}

function jailOwnerMaintainedRefusal(
  workspaceRelative: string,
  verb: WorkspaceMutationVerb,
): { code: string; message: string } | null {
  const name = workspaceRelative.toLowerCase();
  const segments = name.split("/");
  if (isAgentWriteOnlyWorkspaceFile(workspaceRelative)) {
    return {
      code: "protected_path",
      message: `"${workspaceRelative}" belongs to your owner and cannot be ${VERB_WORDING[verb]} here. Leave your owner a note with suggestion_record.`,
    };
  }
  const { files, trees } = jailOwnerMaintainedNames();
  const ownerMaintained =
    files.has(name) || trees.some((tree) => isSegmentPrefix(tree, segments) || isSegmentPrefix(segments, tree));
  if (ownerMaintained) {
    return {
      code: "protected_path",
      message: `"${workspaceRelative}" shapes your instructions, knowledge or skills, so your owner maintains it and it cannot be ${VERB_WORDING[verb]}. Use suggestion_record to note what you would like changed.`,
    };
  }
  return null;
}

/** What the caller should do instead, per entry. */
function remedyFor(entry: string): string {
  const norm = normaliseEntry(entry);
  if (norm === "engram") {
    return "Memory files are Engram's to maintain; save a note with save_memory instead.";
  }
  if (norm === "agents.md" || norm === "role.md") {
    return "Standing instructions load into the prompt every turn: an owner edits them in the Workspace file browser, or with sandbox_agent_edit for a sandboxed agent.";
  }
  return "It is maintained outside the agent file tools.";
}
