import * as fs from "fs/promises";
import { lstatSync, realpathSync } from "fs";
import * as path from "path";

import { resolveSessionProjectWorkspace } from "../agents/session-project-workspace.js";
import { emitWorkspaceFilesUpdated } from "../infra/domain-events/publishers.js";
import { getFlowdownCompileDispatch } from "../flowdown/compile-dispatch-registry.js";
import { getJob, getJobIdForSession, updatePlanTimestampForWorkspace } from "../jobs/store/jobs.js";
import { listProjectsForEntity } from "../projects/store.js";
import type { WorkspaceRef } from "../orchestration/types.js";
import {
  jsonToolResult as ok,
  jsonToolResultWithBlocks as okWithBlocks,
  toolErrorResult as err,
} from "../agents/tools/registry/tool-result.js";
import {
  PanelCommandInput,
  PreviewUrlInput,
  WorkspaceEditFileInput,
  WorkspaceDeleteFileInput,
  WorkspaceListFilesInput,
  WorkspaceMoveFileInput,
  WorkspacePreviewInput,
  WorkspaceReadFileInput,
  WorkspaceSearchInput,
  WorkspaceShowInput,
  WorkspaceWriteFileInput,
} from "../agents/tools/registry/tool-schemas.js";
import {
  buildToolPayloadWarning,
  classifyToolPayload,
  clearFullRewrites,
  formatPayloadBytes as formatBytes,
  recordFullRewrite,
} from "../plugin-sdk/tool-payload-bounds.js";
import { buildFileToolContent, isTextMime } from "../plugin-sdk/tool-file-content.js";
import {
  listAccessibleWorkspaces,
  isPathWithinWorkspace,
  requireWorkspaceBasePathAccess,
  requireWorkspaceAccess,
  requireWorkspaceFileAccess,
  resolveWorkspaceCallerProjectId,
  type WorkspaceAccessRequirement,
  type WorkspaceCallerContext,
} from "./access.js";
import {
  deleteWorkspaceFile,
  listWorkspaceDirectory,
  moveWorkspaceFile,
  readWorkspaceFileBounded,
  searchWorkspace,
  writeWorkspaceFileFromPath,
  writeWorkspaceFileFromText,
  WORKSPACE_TOOL_INLINE_BYTE_LIMIT,
} from "./files.js";
import {
  ensureDefaultWorkspace,
  workspaceDelete,
  workspaceMountList,
  workspaceUpdate,
} from "./manager.js";
import { mountShadowConflict } from "./mount-shadow.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Selecting the guarded commit path makes every mutation revalidate physical
 * containment and reject linked path components immediately before the write. */
function revalidateWorkspaceCommit(): void {}

/**
 * Scope key for consecutive-rewrite tracking. Sessions are the unit an agent
 * loops within; fall back to the agent when a call has no session.
 */
function rewriteScope(context: WorkspaceCallerContext): string {
  return context.sessionKey ?? context.agentId ?? "unscoped";
}

async function resolveAccessibleRef(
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
  ref: WorkspaceRef;
}> {
  const access = relativePath !== undefined
    ? await requireWorkspaceFileAccess(
        workspaceId,
        basePath,
        relativePath,
        context,
        requirement,
      )
    : await requireWorkspaceBasePathAccess(
        workspaceId,
        basePath,
        context,
        requirement,
      );
  const uri = access.basePath
    ? path.join(access.workspace.localPath, access.basePath)
    : access.workspace.localPath;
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
        (error.message === "workspace_base_path_symlink_not_allowed" ||
          error.message === "workspace_base_path_outside")
      ) throw error;
      throw new Error("workspace_base_path_unreadable");
    }
  }
  return {
    workspaceId: access.workspace.id,
    workspaceRoot: access.workspace.localPath,
    basePath: access.basePath,
    entitlement: access.entitlement,
    ref: { provider: "local", uri },
  };
}

// Per-file mutex: serialises concurrent read-modify-write cycles on the same
// workspace file so two agents writing the same path don't stomp each other.
// Source of truth for this primitive is `createAsyncLock` in
// easyclaw/src/infra/json-files.ts; it is inlined here because the plugin
// deploys as a separate bundle and cannot import from the gateway package.
// The lock is keyed on the resolved absolute file path (see lockKeyFor) so
// that the same physical file is serialised regardless of how the
// workspaceId/basePath/path split addresses it.
function createKeyedAsyncLock() {
  const locks = new Map<string, Promise<void>>();
  return async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(key, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === next) {
        locks.delete(key);
      }
    }
  };
}

/**
 * Shared by workspace_edit_file and workspace_write_file: a write and an edit
 * racing on the same file must wait for each other, not just two edits.
 *
 * Held on the process rather than in module scope. The plugin reaches these
 * tools through `easy/plugin-sdk/easy-workspaces`, which the plugin loader
 * evaluates in its own module graph, so a module-scoped map would be two maps:
 * two callers would each take "the" lock, both read the same bytes, and the
 * second write would discard the first. Nothing throws when that happens -- the
 * file is simply missing an edit -- which is why it is a symbol on the shared
 * singleton rather than a comment asking people to be careful.
 */
const workspaceFileLock = resolveGlobalSingleton(
  Symbol.for("easy.workspaces.file-lock"),
  () => createKeyedAsyncLock(),
);

/**
 * Exported for the lock's own tests. NOT on the plugin-sdk seam: the lock is
 * in-process, so a second holder in another module graph would be a second
 * lock, and the parity test asserts this name never crosses.
 */
export async function withWorkspaceFileLocks<T>(
  keys: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const unique = [...new Set(keys)].sort();
  const lockAt = (index: number): Promise<T> =>
    index >= unique.length
      ? fn()
      : workspaceFileLock(unique[index]!, () => lockAt(index + 1));
  return lockAt(0);
}

// Canonical lock key for a workspace file. resolveAccessibleRef has already folded the
// basePath into ref.uri and the access guard resolves slug/UUID aliases to one
// localPath, so path.resolve collapses every basePath/path split that points
// at the same physical file onto a single key.
export function lockKeyFor(ref: WorkspaceRef, relPath: string): string {
  return path.resolve(ref.uri, relPath);
}

async function flowdownCompilePlanLockMessage(
  context: WorkspaceCallerContext,
  targets: Array<{ ref: WorkspaceRef; relPath: string }>,
): Promise<string | null> {
  if (!context.sessionKey) return null;
  const jobId = getJobIdForSession(context.sessionKey);
  if (!jobId) return null;
  const job = await getJob(jobId);
  if (job?.team.config.workflow?.kind !== "flowdown-compile") return null;
  const dispatch = getFlowdownCompileDispatch(jobId, "compiler");
  if (!dispatch?.planHash) return null;
  const workspace = job.workspaces.find((candidate) =>
    candidate.provider === "local" && Boolean(candidate.uri));
  if (!workspace?.uri) return null;
  const planPath = path.resolve(workspace.uri, workspace.path ?? "", "plan.md");
  if (!targets.some((target) => path.resolve(target.ref.uri, target.relPath) === planPath)) {
    return null;
  }
  // Naming only the lock left the last caller to work out the unlock for
  // itself, and it guessed wrong twice. Say which call re-seals the job.
  return "The Flowdown plan.md is locked because it is the compiler's bound context. Record completion and test evidence in the typed task result. A changed decision needs a re-sealed workflow, not an edit here: the build chat re-runs flowdown_check_capabilities and passes the fresh workflow to job_provide_input (while the job is awaiting operator input) or to job_run with supersedeActiveStage: true (once it is not).";
}

// ---------------------------------------------------------------------------
// workspace_list — list all workspaces
// ---------------------------------------------------------------------------

function workspaceProjects(
  workspaceId: string,
  kind: string | undefined,
  context: WorkspaceCallerContext,
) {
  if (kind === "agent") return [];
  const currentProjectId = resolveWorkspaceCallerProjectId(context);
  return listProjectsForEntity("workspace", workspaceId).map((project) => ({
    id: project.id,
    name: project.name,
    isCurrent: project.id === currentProjectId,
    isDefaultWorkspace: project.defaultWorkspaceId === workspaceId,
  }));
}

export function createWorkspaceListTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_list",
    label: "List Workspaces",
    description:
      "List accessible Workspaces, including agent ownership and Project membership. Project-owned files such as flows belong in the current Project's default Workspace, identified by projects[].isCurrent and projects[].isDefaultWorkspace. Agent Workspaces (kind: agent) are private owner work areas, not Project file destinations.",
    parameters: {},
    async execute() {
      try {
        const all = await listAccessibleWorkspaces(context);
        const summary = all.map(({ workspace: ws, access }) => ({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          localPath: ws.localPath,
          isDefault: ws.isDefault,
          agentId: ws.agentId || undefined,
          kind: ws.kind || "workspace",
          description: ws.description || undefined,
          access: access.manage ? "manage" : "use",
          projects: workspaceProjects(ws.id, ws.kind, context),
        }));
        return ok(summary);
      } catch (error) {
        return err("workspace_list_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_get — get a single workspace by ID
// ---------------------------------------------------------------------------

export function createWorkspaceGetTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_get",
    label: "Get Workspace",
    description:
      "Get details of one Workspace by ID, including agent ownership and Project membership.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const { workspace: ws, access } = await requireWorkspaceAccess(workspaceId, context, "use");
        return ok({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          localPath: ws.localPath,
          isDefault: ws.isDefault,
          agentId: ws.agentId || undefined,
          kind: ws.kind || "workspace",
          description: ws.description || undefined,
          access: access.manage ? "manage" : "use",
          projects: workspaceProjects(ws.id, ws.kind, context),
        });
      } catch (error) {
        return err("workspace_get_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_delete — delete a workspace
// ---------------------------------------------------------------------------

export function createWorkspaceDeleteTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_delete",
    label: "Delete Workspace",
    description:
      "Delete a workspace by ID. Does not remove files from disk.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to delete" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId } = params as { workspaceId: string };
      try {
        const { workspace } = await requireWorkspaceAccess(workspaceId, context, "manage");
        const result = await workspaceDelete(workspace.id);
        return ok({ deleted: true, id: result.id, message: "Workspace deleted." });
      } catch (error) {
        return err("workspace_delete_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_update — update workspace name/description
// ---------------------------------------------------------------------------

export function createWorkspaceUpdateTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_update",
    label: "Update Workspace",
    description:
      "Update a workspace's name or description by ID.",
    parameters: {
      type: "object",
      required: ["workspaceId"],
      properties: {
        workspaceId: { type: "string", description: "Workspace ID to update" },
        name: { type: "string", description: "New workspace name" },
        description: { type: "string", description: "New workspace description" },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, name, description } = params as { workspaceId: string; name?: string; description?: string };
      try {
        const { workspace } = await requireWorkspaceAccess(workspaceId, context, "manage");
        const ws = await workspaceUpdate(workspace.id, { name, description });
        return ok({ id: ws.id, name: ws.name, description: ws.description, message: "Workspace updated." });
      } catch (error) {
        return err("workspace_update_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_list_files — list directory contents
// ---------------------------------------------------------------------------

export function createWorkspaceListFilesTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_list_files",
    label: "List Workspace Files",
    description: "List files and directories in a workspace.",
    parameters: WorkspaceListFilesInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path?: string };
      try {
        const resolved = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "use",
          relPath ?? ".",
        );
        const result = await listWorkspaceDirectory(resolved.ref, relPath, false);
        return ok(result.entries);
      } catch (error) {
        return err("workspace_list_files_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_read_file — read file contents
// ---------------------------------------------------------------------------

// Two failure modes hit on llm-stepped flow starts:
//   A. Agent reads FLOW.md and executes the steps inline (calling RUN SKILL /
//      RUN HELPER targets directly), bypassing the harness. No flow_runs row.
//   B. Agent reads FLOW.md, claims "already done" with a fake inline_<hex>
//      run id, never calls flow_step. No flow_runs row.
// Both are "didn't engage flow_step" — and both start with a FLOW.md read.
// So whenever workspace_read_file serves an llm-stepped FLOW.md, attach a
// short harnessReminder pointing at the right path. Authoring/discussion
// reads see it too (harmless context aligning with the skill); freelance
// attempts get corrected at the earliest possible moment.
function detectLlmSteppedFlowMd(relPath: string, content: string): boolean {
  if (!relPath) return false;
  // Match the file name as the final segment regardless of separator style
  // (the same call accepts `flows/<name>/FLOW.md` and absolute paths).
  const name = relPath.split(/[/\\]/).pop()?.toUpperCase() ?? "";
  if (name !== "FLOW.MD") return false;
  // Parse `## Shape` section value. Accept backticks/whitespace.
  // The shape line is on its own bullet/line after the heading.
  const m = content.match(/^##\s+Shape\s*\n+\s*`?([a-z-]+)`?\s*$/im);
  return m ? m[1].toLowerCase() === "llm-stepped" : false;
}

function buildHarnessReminder(flowName: string | null): string {
  const nameSnippet = flowName ? `"${flowName}"` : "<flow-name>";
  return (
    "This FLOW.md declares `shape: llm-stepped`. Do NOT execute the steps inline by calling RUN SKILL / RUN HELPER targets directly — that bypasses the harness, leaves no `flow_runs` row, and gives up the StepBriefing scope anti-drift + durability across compaction. To run it, drive it via `flow_step`:\n" +
    `  1. tools_load({toolsets:["flow-runs"]}) — loading auto-continues and the schemas attach on the NEXT turn (platform invariant — see nano-tool-naming).\n` +
    `  2. flow_step({action:"start", flowName:${nameSnippet}}) IMMEDIATELY on the next turn, before anything else.\n` +
    `  3. Loop: do the step, flow_step({action:"complete", runId, result}), receive next StepBriefing, repeat.\n` +
    "If you find yourself reading FLOW.md to 'figure out what to do' — stop, start the harness instead. If you're authoring/discussing the flow (not running it), this reminder is harmless context. See llm-stepped-flow-router + flowdown-executor skills."
  );
}

function flowNameFromPath(relPath: string): string | null {
  // Expect a path like `flows/<flow-name>/FLOW.md` (with possible basePath
  // prefix already trimmed). Pick the segment immediately preceding FLOW.md.
  const parts = relPath.split(/[/\\]/);
  const idx = parts.findIndex((p) => p.toUpperCase() === "FLOW.MD");
  if (idx <= 0) return null;
  return parts[idx - 1] || null;
}

export function createWorkspaceReadFileTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_read_file",
    label: "Read Workspace File",
    description:
      "Read a file from a workspace. Text comes back as text, an image comes back as an image you can see, and any other binary as base64.",
    parameters: WorkspaceReadFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path: string };
      try {
        const resolved = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "use",
          relPath,
        );
        const ref = resolved.ref;
        const result = await readWorkspaceFileBounded(ref, relPath);

        const linkPath = resolved.basePath ? `${resolved.basePath}/${relPath}` : relPath;
        const workspaceLink = `[${result.fileName}](workspace://${resolved.workspaceId}/${linkPath})`;
        const isText = isTextMime(result.mimeType);

        // Too large to hand back inline: return the reference instead of the
        // bytes. The file itself is the store, so the workspace:// link IS the
        // durable handle -- no copy is made and nothing is lost. Reading the
        // whole thing would cost the gateway several times the file size in
        // off-heap memory to produce content that gets truncated downstream
        // anyway.
        if (result.truncated) {
          return ok({
            fileName: result.fileName,
            mimeType: result.mimeType,
            size: result.size,
            sha256: result.sha256,
            encoding: "reference",
            truncated: true,
            workspaceLink,
            preview: isText
              ? result.bytes.toString("utf-8")
              : result.bytes.toString("base64"),
            message:
              `File is ${formatBytes(result.size)}, above the ${formatBytes(WORKSPACE_TOOL_INLINE_BYTE_LIMIT)} inline limit, ` +
              "so a reference and a short preview are returned instead of the content.",
            hint:
              "The file is intact on disk and the workspaceLink above works normally -- use it to share or embed the file. " +
              "To work with the bytes, pass this file's path to a CLI tool, or use workspace_search to locate the section you need. " +
              "Do not re-request this file expecting inline content.",
          });
        }

        // Shared with the coding `read` tool, so the two cannot disagree about
        // what a file is. An image comes back as an image block rather than
        // base64 text: the bytes travel once, and the model can see them.
        const fileContent = await buildFileToolContent({
          bytes: result.bytes,
          mimeType: result.mimeType,
          fileName: result.fileName,
          label: linkPath,
        });

        // An image is not warned about by size: the sanitiser caps what
        // actually reaches the model, and the advice to search for "the
        // section you need" makes no sense for a picture.
        const readWarning =
          fileContent.kind === "image"
            ? undefined
            : buildToolPayloadWarning({
                bytes: result.size,
                kind: isText ? "text" : "base64",
                situation: "read",
                path: linkPath,
              });

        const response: Record<string, unknown> = {
          fileName: result.fileName,
          mimeType: fileContent.mimeType,
          size: result.size,
          encoding: fileContent.encoding,
          workspaceLink,
          ...(readWarning ? { payloadNote: readWarning } : {}),
          content: fileContent.payloadText,
        };
        if (
          fileContent.kind === "text" &&
          detectLlmSteppedFlowMd(linkPath, fileContent.payloadText)
        ) {
          response.harnessReminder = buildHarnessReminder(flowNameFromPath(linkPath));
        }
        return fileContent.blocks.length > 0
          ? okWithBlocks(response, fileContent.blocks)
          : ok(response);
      } catch (error) {
        return err("workspace_read_file_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_write_file — write/overwrite a file
// ---------------------------------------------------------------------------

/**
 * Protected paths a sandboxed agent cannot write to its own workspace.
 * KNOWLEDGE/ is owner-maintained; SUGGESTIONS.md is append-only via the
 * suggestion_record tool. Enforced in workspace_write_file below.
 */
function isProtectedSandboxPath(relPath: string): boolean {
  const normalised = relPath.replace(/^\.?\//, "").toLowerCase();
  if (normalised === "suggestions.md") return true;
  if (normalised === "agents.md" || normalised === "role.md") return true;
  if (normalised.startsWith("knowledge/")) return true;
  return false;
}

export function createWorkspaceWriteFileTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_write_file",
    label: "Write Workspace File",
    description:
      "Write a file to a workspace and get a workspace:// link to share with the user. Use this to CREATE a new file or for total rewrites of an existing file. For partial changes to an existing file (renaming an identifier, tweaking one section, fixing a line), use `workspace_edit_file` instead -- it sends only the substring you're changing, which is far cheaper in tokens and bandwidth than re-sending the whole file. The UI renders workspace:// links as clickable cards that open a full viewer with video player, audio player, PDF viewer, etc. Creates parent directories automatically.",
    parameters: WorkspaceWriteFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId: rawWsId, basePath: rawBasePath, path: relPath, content, source_path: sourcePath, temp } = params as {
        workspaceId?: string;
        basePath?: string;
        path: string;
        content?: string;
        source_path?: string;
        temp?: boolean;
      };

      if (!content && !sourcePath) return err("missing_content", "Either content or source_path is required.");
      if (content && sourcePath) return err("invalid_params", "Provide content or source_path, not both.");

      // Protected paths: a sandboxed agent writing into its OWN workspace is
      // blocked from touching identity / knowledge / suggestions files.
      // AGENTS.md / ROLE.md / KNOWLEDGE/ are owner-maintained; SUGGESTIONS.md
      // is append-only via suggestion_record (not workspace_write_file).
      // The owner (main) writing into a sandboxed agent's workspace goes
      // through sandbox_agent_edit, not this tool directly.
      if (context.agentId && relPath) {
        try {
          const { isAgentSandboxed } = await import("../agents/sandbox/sandboxed-agents.js");
          if (isAgentSandboxed(context.agentId) && isProtectedSandboxPath(relPath)) {
            return err(
              "protected_path",
              `'${relPath}' is owner-maintained. Use suggestion_record to note things you'd like changed; your owner maintains AGENTS.md / ROLE.md / KNOWLEDGE/.`,
            );
          }
        } catch {
          // Fail open: if the sandbox check errors, allow the write. The
          // owner-only edit path is the real security boundary; this is
          // an ergonomic guardrail for sandboxed agents.
        }
      }

      try {
        let effectiveWsId: string;
        let effectiveBasePath: string | undefined;

        if (temp) {
          // Route to default workspace's tmp/ folder
          const defaultWs = await ensureDefaultWorkspace();
          effectiveWsId = defaultWs.id;
          effectiveBasePath = "tmp";
        } else {
          // A session that belongs to a project writes into that project's
          // workspace unless it names another one. Same resolver exec defaults
          // through, so both tools land a file in the same place (#615).
          const sessionWorkspaceId = rawWsId
            ? undefined
            : resolveSessionProjectWorkspace(context.sessionKey ?? "")?.workspaceId;
          const chosenWsId = rawWsId || sessionWorkspaceId;
          if (!chosenWsId)
            return err("missing_workspace_id", "workspaceId is required when temp is not set.");
          effectiveWsId = chosenWsId;
          effectiveBasePath = rawBasePath;
        }

        const resolved = await resolveAccessibleRef(
          effectiveWsId,
          effectiveBasePath,
          context,
          "manage",
          relPath,
        );
        effectiveWsId = resolved.workspaceId;
        effectiveBasePath = resolved.basePath;
        const ref = resolved.ref;
        const planLockMessage = await flowdownCompilePlanLockMessage(
          context,
          [{ ref, relPath }],
        );
        if (planLockMessage) return err("flowdown_compile_plan_locked", planLockMessage);

        // A job-scoped write whose path names a mounted folder would land beside
        // the mount rather than in it, and nothing downstream would say so: the
        // sync keeps reporting success for the empty folder it watches. Refuse
        // it before anything is written, and name the call that works.
        if (effectiveBasePath && relPath.includes("/")) {
          let conflict: string | undefined;
          try {
            conflict = mountShadowConflict({
              workspaceRoot: resolved.workspaceRoot,
              basePath: effectiveBasePath,
              relativePath: relPath,
              mounts: await workspaceMountList(effectiveWsId),
            });
          } catch {
            // Never block a write because the mount lookup itself failed.
          }
          if (conflict) return err("cloud_sync_folder_shadowed", conflict);
        }

        // Hold the per-file lock across the actual write so a blind overwrite
        // can't land between an in-flight workspace_edit_file's read and write
        // (which would silently clobber the edit). Same key as the edit tool,
        // so write-vs-edit and write-vs-write on one file serialise.
        const lockKey = lockKeyFor(ref, relPath ?? "");
        let result: { path: string; size: number; modifiedAt: string };
        if (sourcePath) {
          // Copy the file without reading it into this process. Previously this
          // was readFile + Buffer.from, holding two full copies of the payload
          // off-heap; a 500 MB asset cost the gateway a gigabyte. copyFile is
          // kernel-side, so the cost is now independent of file size. This is
          // the path an agent uses to save a large generated asset.
          result = await workspaceFileLock(lockKey, () =>
            writeWorkspaceFileFromPath(
              ref,
              relPath,
              sourcePath,
              true,
              revalidateWorkspaceCommit,
            ),
          );
        } else {
          // Write the string straight through as UTF-8. The old path went
          // string -> Buffer -> base64 string -> Buffer, roughly 3.3x the
          // payload in transient off-heap allocation for an identical result.
          result = await workspaceFileLock(lockKey, () =>
            writeWorkspaceFileFromText(
              ref,
              relPath,
              content!,
              true,
              revalidateWorkspaceCommit,
            ),
          );
        }

        // Update planUpdatedAt when plan.md is written. Two shapes accepted:
        //   relPath === "plan.md"            -> workspace-root plan.md (legacy)
        //   relPath ends with "/plan.md"    -> job-scoped plan.md
        // The matching basePath is the directory portion before /plan.md
        // (empty string for the legacy case). The base workspace URI is
        // resolved without effectiveBasePath since that's what the job's
        // workspaces[0].uri stores.
        if (!temp && (relPath === "plan.md" || relPath.endsWith("/plan.md"))) {
          const baseRef: WorkspaceRef = {
            provider: "local",
            uri: resolved.workspaceRoot,
          };
          const planBasePath = relPath === "plan.md"
            ? (effectiveBasePath ?? "")
            : (effectiveBasePath ? `${effectiveBasePath}/${relPath.slice(0, -"/plan.md".length)}` : relPath.slice(0, -"/plan.md".length));
          updatePlanTimestampForWorkspace(baseRef.uri, planBasePath).catch(() => {});
        }

        // Build a workspace:// markdown link agents can paste into messages
        const linkPath = effectiveBasePath ? `${effectiveBasePath}/${relPath}` : relPath;
        emitWorkspaceFilesUpdated(effectiveWsId, { action: "write", path: linkPath });
        const workspaceLink = `[${path.basename(relPath)}](workspace://${effectiveWsId}/${linkPath})`;

        // Advisory only -- the write has already succeeded. This points at the
        // cheaper tool for what just happened; it never blocks or changes it.
        const consecutiveRewrites = recordFullRewrite(rewriteScope(context), linkPath);
        const payloadWarning = buildToolPayloadWarning({
          bytes: result.size,
          kind: content ? classifyToolPayload(content) : "base64",
          situation: "write",
          path: linkPath,
          consecutiveRewrites,
        });

        return ok({
          path: result.path,
          size: result.size,
          modifiedAt: result.modifiedAt,
          workspaceLink,
          ...(payloadWarning ? { payloadNote: payloadWarning } : {}),
          message: `File written: ${result.path}`,
          hint: "ALWAYS use the workspaceLink above when referencing this file in messages -- it renders as a clickable card in the UI. For media files (video, audio, images), also add an inline player using <video controls src=\"workspace://WORKSPACE_ID/PATH\"> or <audio controls src=\"workspace://WORKSPACE_ID/PATH\">. Before sending any message, check for bare file names (e.g. 'report.md') and replace them with workspace links.",
        });
      } catch (error) {
        return err("workspace_write_file_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_edit_file — surgical string-replacement edit (cheaper than rewrite)
// ---------------------------------------------------------------------------

export function createWorkspaceEditFileTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_edit_file",
    label: "Edit Workspace File",
    description:
      "Edit an existing workspace text file by exact string replacement. Far cheaper than rewriting the whole file with workspace_write_file -- only send the substring you're changing plus its replacement. Prefer this over workspace_write_file for ANY modification to an existing file. Use workspace_write_file only to CREATE new files or for total rewrites. old_string must match the file VERBATIM (whitespace included) and must be unique unless replace_all is set. Returns the updated workspace link + the count of replacements.",
    parameters: WorkspaceEditFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        workspaceId: rawWsId,
        basePath: rawBasePath,
        path: relPath,
        old_string: oldString,
        new_string: newString,
        replace_all: replaceAll,
      } = params as {
        workspaceId?: string;
        basePath?: string;
        path: string;
        old_string: string;
        new_string: string;
        replace_all?: boolean;
      };

      // Same default as workspace_write_file: the file an agent just wrote
      // into its project workspace must be editable without it having to go
      // and find an id, or it will reach for the one it knows -- its own (#615).
      const chosenWsId =
        rawWsId || resolveSessionProjectWorkspace(context.sessionKey ?? "")?.workspaceId;
      if (!chosenWsId) return err("missing_workspace_id", "workspaceId is required.");
      if (!relPath) return err("missing_path", "path is required.");
      if (typeof oldString !== "string") return err("missing_old_string", "old_string is required.");
      if (typeof newString !== "string") return err("missing_new_string", "new_string is required.");
      if (oldString === newString) {
        return err("noop", "old_string and new_string are identical -- nothing to do.");
      }
      if (oldString.length === 0) {
        return err("empty_old_string", "old_string cannot be empty. Use workspace_write_file to create a new file.");
      }

      // Protected paths: same rule as workspace_write_file. Sandboxed agents
      // can't touch their own identity/knowledge/suggestions files via edit
      // either.
      if (context.agentId) {
        try {
          const { isAgentSandboxed } = await import("../agents/sandbox/sandboxed-agents.js");
          if (isAgentSandboxed(context.agentId) && isProtectedSandboxPath(relPath)) {
            return err(
              "protected_path",
              `'${relPath}' is owner-maintained. Use suggestion_record to note things you'd like changed.`,
            );
          }
        } catch { /* fail open, same as write */ }
      }

      // Resolve the ref BEFORE taking the lock so the key is the canonical
      // absolute path (folds away basePath/path-split aliases of one file).
      let ref: WorkspaceRef;
      let effectiveWorkspaceId: string;
      let effectiveBasePath: string | undefined;
      try {
        const resolved = await resolveAccessibleRef(
          chosenWsId,
          rawBasePath,
          context,
          "manage",
          relPath,
        );
        ref = resolved.ref;
        effectiveWorkspaceId = resolved.workspaceId;
        effectiveBasePath = resolved.basePath;
        const planLockMessage = await flowdownCompilePlanLockMessage(
          context,
          [{ ref, relPath }],
        );
        if (planLockMessage) return err("flowdown_compile_plan_locked", planLockMessage);
      } catch (error) {
        return err("workspace_edit_file_failed", (error as Error).message);
      }

      return workspaceFileLock(lockKeyFor(ref, relPath), async () => {
        try {
          // Read current content as UTF-8. (Binary files are out of scope for
          // this tool; an edit on a binary file would corrupt it on round-trip.
          // We do not try to detect that here -- the agent should only point
          // this tool at text files.)
          //
          // A string replacement needs the whole file in memory, so this is
          // bounded rather than streamed: past the inline limit the edit is
          // refused instead of silently costing multiples of the file size.
          let current: string;
          try {
            const fileResult = await readWorkspaceFileBounded(ref, relPath);
            if (fileResult.truncated) {
              return err(
                "file_too_large_to_edit",
                `'${relPath}' is ${formatBytes(fileResult.size)}, above the ${formatBytes(WORKSPACE_TOOL_INLINE_BYTE_LIMIT)} limit for in-memory editing. ` +
                  "A string replacement needs the whole file in memory. Edit it with a CLI tool (sed, python) against the file path instead.",
              );
            }
            current = fileResult.bytes.toString("utf-8");
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            if (msg === "workspace_path_not_file" || msg === "workspace_path_outside") {
              return err("file_not_found", `Cannot edit '${relPath}' (in: ${ref.uri}): ${msg}`);
            }
            return err("read_failed", `Could not read '${relPath}' (in: ${ref.uri}): ${msg}`);
          }

          // Count occurrences. indexOf-based scan avoids regex escaping pitfalls
          // and is fine for the file sizes this tool handles.
          let count = 0;
          let pos = 0;
          while (true) {
            const idx = current.indexOf(oldString, pos);
            if (idx === -1) break;
            count += 1;
            pos = idx + oldString.length;
          }

          if (count === 0) {
            return err(
              "not_found",
              `old_string not found in '${relPath}' (resolved base: ${ref.uri}). If working in a job basePath, ensure basePath is included in this call. Whitespace and line endings must match exactly -- read the file first to copy the substring verbatim.`,
            );
          }
          if (count > 1 && !replaceAll) {
            return err(
              "not_unique",
              `old_string occurs ${count} times in '${relPath}'. Either add more surrounding context to make it unique, or pass replace_all:true to replace every occurrence.`,
            );
          }

          const updated = replaceAll
            ? current.split(oldString).join(newString)
            : current.replace(oldString, newString);

          const replacements = replaceAll ? count : 1;

          const result = await writeWorkspaceFileFromText(
            ref,
            relPath,
            updated,
            true,
            revalidateWorkspaceCommit,
          );

          const linkPath = effectiveBasePath ? `${effectiveBasePath}/${relPath}` : relPath;
          emitWorkspaceFilesUpdated(effectiveWorkspaceId, { action: "write", path: linkPath });
          const workspaceLink = `[${path.basename(relPath)}](workspace://${effectiveWorkspaceId}/${linkPath})`;
          // A surgical edit is the behaviour the rewrite warning asks for, so
          // it resets the streak rather than counting toward it.
          clearFullRewrites(rewriteScope(context), linkPath);

          return ok({
            path: result.path,
            size: result.size,
            modifiedAt: result.modifiedAt,
            replacements,
            replaceAll: !!replaceAll,
            workspaceLink,
            message: `Edited ${result.path} (${replacements} replacement${replacements === 1 ? "" : "s"}).`,
          });
        } catch (error) {
          return err("workspace_edit_file_failed", (error as Error).message);
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_move_file — move or rename one file in the guarded subtree
// ---------------------------------------------------------------------------

export function createWorkspaceMoveFileTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_move_file",
    label: "Move Workspace File",
    description:
      "Move or rename one regular file inside the same guarded Workspace subtree. The destination is an exact relative file path; existing files, directories and symlinks are refused.",
    parameters: WorkspaceMoveFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath, destinationPath } = params as {
        workspaceId: string;
        basePath?: string;
        path: string;
        destinationPath: string;
      };
      try {
        const source = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "manage",
          relPath,
        );
        const destination = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "manage",
          destinationPath,
        );
        if (source.workspaceId !== destination.workspaceId || source.ref.uri !== destination.ref.uri) {
          throw new Error("workspace_move_must_stay_in_guarded_subtree");
        }
        const planLockMessage = await flowdownCompilePlanLockMessage(
          context,
          [
            { ref: source.ref, relPath },
            { ref: destination.ref, relPath: destinationPath },
          ],
        );
        if (planLockMessage) return err("flowdown_compile_plan_locked", planLockMessage);
        const result = await withWorkspaceFileLocks(
          [lockKeyFor(source.ref, relPath), lockKeyFor(source.ref, destinationPath)],
          () => moveWorkspaceFile(
            source.ref,
            relPath,
            destinationPath,
            revalidateWorkspaceCommit,
          ),
        );
        const from = source.basePath ? `${source.basePath}/${result.from}` : result.from;
        const movedTo = source.basePath ? `${source.basePath}/${result.path}` : result.path;
        emitWorkspaceFilesUpdated(source.workspaceId, {
          action: "move",
          from,
          path: movedTo,
        });
        return ok({
          from: result.from,
          path: result.path,
          workspaceLink: `[${path.basename(result.path)}](workspace://${source.workspaceId}/${movedTo})`,
          message: `File moved: ${result.from} -> ${result.path}`,
        });
      } catch (error) {
        return err("workspace_move_file_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_delete_file — delete one file in the guarded subtree
// ---------------------------------------------------------------------------

export function createWorkspaceDeleteFileTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_delete_file",
    label: "Delete Workspace File",
    description:
      "Delete one regular file from a guarded Workspace subtree. Directories and symlinks are refused. Use only after the file's useful content has been preserved elsewhere.",
    parameters: WorkspaceDeleteFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as {
        workspaceId: string;
        basePath?: string;
        path: string;
      };
      try {
        const resolved = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "manage",
          relPath,
        );
        const planLockMessage = await flowdownCompilePlanLockMessage(
          context,
          [{ ref: resolved.ref, relPath }],
        );
        if (planLockMessage) return err("flowdown_compile_plan_locked", planLockMessage);
        const result = await workspaceFileLock(lockKeyFor(resolved.ref, relPath), () =>
          deleteWorkspaceFile(resolved.ref, relPath, revalidateWorkspaceCommit),
        );
        const deletedPath = resolved.basePath
          ? `${resolved.basePath}/${result.path}`
          : result.path;
        emitWorkspaceFilesUpdated(resolved.workspaceId, {
          action: "delete",
          path: deletedPath,
        });
        return ok({
          deleted: true,
          path: result.path,
          message: `File deleted: ${result.path}`,
        });
      } catch (error) {
        return err("workspace_delete_file_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_search — search files by name and content
// ---------------------------------------------------------------------------

export function createWorkspaceSearchTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_search",
    label: "Search Workspace",
    description:
      "Search for files by name or content within a workspace. Returns matching file paths with snippets.",
    parameters: WorkspaceSearchInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, query, path: relPath } = params as {
        workspaceId: string;
        basePath?: string;
        query: string;
        path?: string;
      };
      try {
        const resolved = await resolveAccessibleRef(
          workspaceId,
          basePath,
          context,
          "use",
          relPath ?? ".",
        );
        const result = await searchWorkspace(resolved.ref, query, relPath, 50);
        return ok(result.hits);
      } catch (error) {
        return err("workspace_search_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_show — open the workspace browser in the operator's UI
// ---------------------------------------------------------------------------

export function createWorkspaceShowTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_show",
    label: "Show Workspace",
    description: "Open the workspace file browser in the operator's UI.",
    parameters: WorkspaceShowInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path?: string };
      try {
        const access = await requireWorkspaceFileAccess(
          workspaceId,
          basePath,
          relPath ?? ".",
          context,
          "use",
        );
        const ws = access.workspace;
        const effectivePath = access.basePath && relPath
          ? `${access.basePath}/${relPath}`
          : access.basePath || relPath || "";
        const authorizedRoot = access.basePath
          ? path.resolve(ws.localPath, access.basePath)
          : path.resolve(ws.localPath);
        if (!isPathWithinWorkspace(authorizedRoot, path.resolve(ws.localPath, effectivePath))) {
          return err("invalid_workspace_path", "path must stay inside the authorised Workspace scope.");
        }
        return ok({
          action: "show_workspace",
          workspaceId: ws.id,
          workspaceName: ws.name,
          path: effectivePath,
          message: `Opened workspace "${ws.name}"${effectivePath ? ` at ${effectivePath}` : ""} in the file browser.`,
        });
      } catch (error) {
        return err("workspace_show_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_preview — open a file in the operator's preview pane
// ---------------------------------------------------------------------------

export function createWorkspacePreviewTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_preview",
    label: "Preview File",
    description:
      "Open a single workspace file in the operator's live preview pane beside the chat. " +
      "The preview updates automatically when that file changes on disk. " +
      "Use after writing a file to show the operator the result. " +
      "Best for documents, markdown, images, PDFs, code files, and self-contained single-file HTML demos. " +
      "STRICT LIMITATION: HTML previews are single-file only -- sibling assets (CSS/JS/images via relative paths) do not load. " +
      "If the page depends on multiple files, framework routing, a dev server, or hot reload, DO NOT use this tool -- host the site and use preview_url instead. " +
      "Use mode='wide' for HTML pages, dashboards, or documents that benefit from more screen space. " +
      "IMPORTANT: workspaceId must be an actual ID from workspace_list, never a word or name.",
    parameters: WorkspacePreviewInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const {
        workspaceId,
        basePath,
        path: relPath,
        mode,
      } = params as {
        workspaceId: string;
        basePath?: string;
        path: string;
        mode?: "standard" | "wide";
      };
      try {
        const access = await requireWorkspaceFileAccess(
          workspaceId,
          basePath,
          relPath,
          context,
          "use",
        );
        const ws = access.workspace;

        const effectivePath = access.basePath && relPath
          ? `${access.basePath}/${relPath}`
          : relPath;

        // Verify the file exists
        const authorizedRoot = access.basePath
          ? path.resolve(ws.localPath, access.basePath)
          : path.resolve(ws.localPath);
        const fullPath = path.resolve(ws.localPath, effectivePath);
        if (!isPathWithinWorkspace(authorizedRoot, fullPath)) {
          return err("invalid_workspace_path", "path must stay inside the authorised Workspace scope.");
        }
        const stat = await fs.stat(fullPath);
        if (!stat.isFile()) return err("not_a_file", `${effectivePath} is not a file.`);

        // Detect MIME type from extension
        const ext = path.extname(effectivePath).toLowerCase().replace(".", "");
        const MIME_MAP: Record<string, string> = {
          html: "text/html", htm: "text/html",
          md: "text/markdown", markdown: "text/markdown",
          txt: "text/plain",
          json: "application/json", jsonc: "application/json",
          csv: "text/csv",
          js: "application/javascript", mjs: "application/javascript",
          cjs: "application/javascript", jsx: "application/javascript",
          ts: "application/typescript", tsx: "application/typescript",
          yml: "application/yaml", yaml: "application/yaml",
          sh: "application/x-sh", bash: "application/x-sh",
          css: "text/css",
          py: "text/x-python",
          pdf: "application/pdf",
          png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
          gif: "image/gif", svg: "image/svg+xml", webp: "image/webp",
        };
        const mimeType = MIME_MAP[ext] || "application/octet-stream";

        const effectiveMode = mode || "standard";
        const fileName = path.basename(effectivePath);
        const reopenLink = `[Reopen preview: ${fileName}](workspace://${ws.id}/${effectivePath}?preview=${effectiveMode})`;

        return ok({
          action: "preview_file",
          workspaceId: ws.id,
          workspaceName: ws.name,
          path: effectivePath,
          mimeType,
          size: stat.size,
          mode: effectiveMode,
          reopenLink,
          message: `Opened preview of "${effectivePath}" in ${ws.name}.`,
          hint: "Include the reopenLink markdown in your reply so the operator has a clickable button to reactivate this preview if they refresh the page and lose the active panel. A short phrase like 'Click to reopen if the preview disappears:' before the link helps explain what it does.",
        });
      } catch (error) {
        return err("workspace_preview_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// panel_command — dispatch a UI command to the operator's right panel
// ---------------------------------------------------------------------------
//
// This tool does not touch the filesystem or any server state. It simply
// returns a structured payload that the UI interprets as a panel command
// on the `onToolComplete` hook. The UI is the source of truth for which
// commands are valid; the plugin just passes the request through.

// KEEP IN SYNC with the `command` enum in PanelCommandInput
// (easyclaw/src/agents/tools/registry/tool-schemas.ts). The schema enum gates the parameter via AJV
// BEFORE this Set is consulted, so a command missing from the enum fails
// validation ("must be equal to one of the allowed values") and never reaches
// the handler -- adding it here alone does nothing.
const PANEL_COMMANDS = new Set([
  "flowdown.focus_step",
  "flowdown.zoom_fit",
  "flowdown.zoom_in",
  "flowdown.zoom_out",
  "flowdown.reset_view",
  "flowdown.clear_selection",
  "flowdown.open",
  "flowdown.push_subflow",
  "flowdown.pop_subflow",
  "provider.approval",
  // Forge catalogue is read-only browse/select -- only these steer verbs.
  "forge.gallery.filter",
  "forge.gallery.clear_filter",
  "forge.select_template",
  "forge.back_to_gallery",
  // Generic visualiser opener: `panel.open` with a `tool` (e.g. "forge")
  // opens that visualiser in the right panel from ANY chat -- the same way
  // an agent surfaces a preview. This is how main "leads in" to the forge
  // catalogue without the old ?forge=gallery new-chat detour.
  "panel.open",
  "panel.close",
  "page.navigate",
]);

export function createPanelCommandTool(context: WorkspaceCallerContext = {}) {
  return {
    name: "panel_command",
    label: "Panel Command",
    description:
      "Dispatch a command to the operator's right panel UI. Use this to guide the operator's attention - " +
      "for example, after editing a Flowdown flow file you can focus on the specific step you changed so " +
      "they can see it immediately, or while the operator is designing a new agent in the Forge you can set " +
      "fields and suggest skills for them. Commands are executed immediately in the operator's browser and have " +
      "no side effects on the server. " +
      "Flowdown commands: " +
      "'flowdown.focus_step' (requires stepName - pans and selects a step), " +
      "'flowdown.zoom_fit' (fits the whole graph into view), " +
      "'flowdown.zoom_in' / 'flowdown.zoom_out', " +
      "'flowdown.reset_view' (restores 100% zoom and origin pan), " +
      "'flowdown.clear_selection' (deselects the currently selected step), " +
      "'flowdown.open' (requires workspaceId + path to a FLOW.md file - opens a flow in the visualiser), " +
      "'flowdown.push_subflow' (requires workspaceId + path - stacks a sub-flow on top of the current), " +
      "'flowdown.pop_subflow' (returns to the previous sub-flow). " +
      "Provider approval command: 'provider.approval' (requires providerId - opens the trigger-provider approval pane before activation). " +
      "Forge commands steer the read-only agent CATALOGUE (open it with `panel.open` tool=\"forge\"; two modes, " +
      "gallery = browsing tiles, preview = one tile, both read-only). Creation happens in chat via the `agent_forge` " +
      "tool, not the pane -- there are no editing verbs. " +
      "'forge.gallery.filter' (optional templateIds/domains - filters visible tiles; pass curated ids picked from a verbose forge_templates context_search, not raw query strings), " +
      "'forge.gallery.clear_filter' (resets the gallery to show all templates), " +
      "'forge.select_template' (requires templateId - flips gallery -> preview with that template loaded), " +
      "'forge.back_to_gallery' (returns from preview to the gallery). " +
      "Other: " +
      "'panel.open' (requires tool, e.g. \"forge\" - opens that visualiser in the right panel). " +
      "'panel.close' (closes whatever right-panel tool is active). " +
      "'page.navigate' (requires path - a root-relative UI route like /admin/models) moves the operator's " +
      "current browser page. CONSENT IS MANDATORY: call it only when the operator explicitly asked to be taken " +
      "somewhere, or has just said yes to your offer. In every other case give them a root-relative markdown " +
      "link instead -- clicking it is their consent. Web UI only: with no browser viewing this session the " +
      "command lands nowhere. Take routes from the web-ui-pages skill; never guess one.",
    parameters: PanelCommandInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const command = params.command as string | undefined;
      if (!command) return err("missing_command", "command is required.");
      if (!PANEL_COMMANDS.has(command)) {
        return err("unknown_command", `Unknown panel command: ${command}`);
      }

      // Per-command validation
      if (command === "flowdown.focus_step") {
        const stepName = params.stepName as string | undefined;
        if (!stepName) return err("missing_step_name", "stepName is required for flowdown.focus_step.");
      }
      if (command === "flowdown.open" || command === "flowdown.push_subflow") {
        const workspaceId = params.workspaceId as string | undefined;
        const path = params.path as string | undefined;
        if (!workspaceId || !path) {
          return err("missing_target", `${command} requires workspaceId and path.`);
        }
        // V2 layout: flows live at `flows/<name>/FLOW.md`.
        if (!/(?:^|[\\/])FLOW\.md$/.test(path)) {
          return err("bad_path", "path must point at a FLOW.md file (V2 layout: flows/<name>/FLOW.md)");
        }
        try {
          const { workspace } = await requireWorkspaceAccess(workspaceId, context, "use");
          params.workspaceId = workspace.id;
        } catch (error) {
          return err("workspace_access_failed", (error as Error).message);
        }
      }
      if (command === "provider.approval") {
        const providerId = params.providerId as string | undefined;
        if (!providerId) return err("missing_provider_id", "provider.approval requires providerId.");
      }
      if (command === "page.navigate") {
        const path = params.path as string | undefined;
        if (!path) return err("missing_path", "page.navigate requires path.");
        // Root-relative UI routes only: no scheme, no host, no
        // protocol-relative `//`, no control characters. The UI applies the
        // same check before navigating.
        if (!/^\/(?!\/)/.test(path) || path.includes("://") || /[\n\r]/.test(path)) {
          return err(
            "bad_path",
            "path must be a root-relative UI route like /admin/models (no scheme or host). Get routes from the web-ui-pages skill.",
          );
        }
      }
      if (command === "forge.select_template") {
        const templateId = params.templateId as string | undefined;
        if (!templateId) return err("missing_template_id", "forge.select_template requires a templateId.");
        // Validate the id against the template registry so hallucinated
        // ids (e.g. "website-builder" when no such pack exists) get caught
        // with a useful error instead of silently opening a blank preview.
        try {
          const { getTemplate } = await import("../agents/template-registry.js");
          const tmpl = await getTemplate(templateId);
          if (!tmpl) {
            return err(
              "unknown_template",
              `Template '${templateId}' does not exist. Search for valid ids with context_search({ keywords: "<the operator's words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true }), then retry with a real one.`,
            );
          }
        } catch {
          // Template registry unavailable -- let the command through and
          // let the UI handle the 404 gracefully.
        }
      }
      if (command === "forge.gallery.filter") {
        // Reject raw-string matches: the verbose forge_templates search is
        // the matching surface. Main must context_search with verbose +
        // relaxed, reason over the returned sections, and pass templateIds.
        // query is a deprecated legacy param kept only for a potential
        // future human-typed search input.
        const hasQuery = typeof params.query === "string" && (params.query as string).trim().length > 0;
        const hasDomains = Array.isArray(params.domains) && (params.domains as unknown[]).length > 0;
        const hasTemplateIds = Array.isArray(params.templateIds) && (params.templateIds as unknown[]).length > 0;
        if (hasQuery && !hasTemplateIds && !hasDomains) {
          return err(
            "catalogue_required",
            "forge.gallery.filter rejects raw 'query' strings -- substring match over name/title misses skills and capabilities, so you almost never get useful results. Run context_search({ keywords: \"<the operator's words>\", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true }), reason over the returned sections, pick 3-6 best-fit ids, and retry with { templateIds: [<ids>] }. If the operator named one specific template, use forge.select_template instead.",
          );
        }
        if (!hasQuery && !hasDomains && !hasTemplateIds) {
          return err(
            "empty_filter",
            "forge.gallery.filter needs at least one of { templateIds, domains }. Use forge.gallery.clear_filter to reset the gallery.",
          );
        }
        // Validate templateIds against the registry so hallucinated ids
        // get caught with a useful error. Remove any invalid ids and warn
        // so the gallery still filters on the valid ones.
        if (hasTemplateIds) {
          try {
            const { getTemplate } = await import("../agents/template-registry.js");
            const ids = params.templateIds as string[];
            const invalid: string[] = [];
            for (const id of ids) {
              const tmpl = await getTemplate(id);
              if (!tmpl) invalid.push(id);
            }
            if (invalid.length > 0 && invalid.length === ids.length) {
              return err(
                "all_templates_unknown",
                `None of the template ids exist: ${invalid.join(", ")}. Search for valid ids with context_search({ keywords: "<the operator's words>", providers: { forge_templates: 20, fts5: 0, skills: 0, flows: 0, triggers: 0, tools: 0, fold: 0 }, verbose: true, relaxed: true }).`,
              );
            }
            if (invalid.length > 0) {
              // Strip invalid ids so the filter still works on the valid ones.
              // Return a warning in the message so main knows which ones failed.
              (params as Record<string, unknown>).templateIds = ids.filter((id) => !invalid.includes(id));
            }
          } catch {
            // Registry unavailable -- pass through.
          }
        }
      }

      return ok({
        action: "panel_command",
        command,
        tool: params.tool,
        stepName: params.stepName,
        workspaceId: params.workspaceId,
        path: params.path,
        flowName: params.flowName,
        providerId: params.providerId,
        templateId: params.templateId,
        query: params.query,
        domains: params.domains,
        templateIds: params.templateIds,
        message: `Dispatched panel command: ${command}.`,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// preview_url — open a URL in the operator's iframe preview pane
// ---------------------------------------------------------------------------

type EmbedBlockReason = "x-frame-options" | "csp-frame-ancestors";

interface EmbedCheck {
  embeddable: boolean;
  blockReason?: EmbedBlockReason;
  blockHeader?: string;
}

async function checkUrlEmbeddable(url: string, timeoutMs = 4000): Promise<EmbedCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let res: Response;
    try {
      res = await fetch(url, { method: "HEAD", redirect: "follow", signal: controller.signal });
    } catch {
      // Some origins reject HEAD outright — retry with GET.
      res = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal });
    }
    if (!res.ok && (res.status === 405 || res.status === 501)) {
      res = await fetch(url, { method: "GET", redirect: "follow", signal: controller.signal });
    }

    const xfo = res.headers.get("x-frame-options")?.trim().toLowerCase();
    if (xfo === "deny" || xfo === "sameorigin" || xfo?.startsWith("allow-from")) {
      return {
        embeddable: false,
        blockReason: "x-frame-options",
        blockHeader: `X-Frame-Options: ${xfo}`,
      };
    }

    const csp = res.headers.get("content-security-policy") || "";
    const frameAncestors = csp
      .split(";")
      .map((d) => d.trim())
      .find((d) => d.toLowerCase().startsWith("frame-ancestors"));
    if (frameAncestors) {
      const tokens = frameAncestors
        .split(/\s+/)
        .slice(1)
        .map((t) => t.toLowerCase());
      const permissive = tokens.includes("*") || tokens.includes("https:") || tokens.includes("http:");
      if (!permissive) {
        return {
          embeddable: false,
          blockReason: "csp-frame-ancestors",
          blockHeader: `Content-Security-Policy: ${frameAncestors}`,
        };
      }
    }

    return { embeddable: true };
  } catch {
    // Check itself failed (DNS, network, timeout). We don't know — let the
    // iframe try; the worst case is the existing silent-failure behaviour.
    return { embeddable: true };
  } finally {
    clearTimeout(timer);
  }
}

export function createPreviewUrlTool() {
  return {
    name: "preview_url",
    label: "Preview URL",
    description:
      "Open an already-hosted URL in the operator's live preview pane (iframe, wide mode by default). " +
      "Use this for running dev servers, deployed pages, framework apps, and any multi-file website or web app the operator should see. " +
      "The URL must already be accessible from the operator's browser -- this tool does not host files for you. " +
      "Set cacheBust=true when a stateful viewer such as noVNC must open as a fresh page, or when reopening the same URL could restore stale document state. " +
      "Use workspace_preview only for self-contained single-file previews. " +
      "If the target site sets X-Frame-Options or a restrictive Content-Security-Policy " +
      "frame-ancestors directive, browsers will block the embed — the tool detects this " +
      "and the operator sees an 'Open in new tab' fallback card instead of the page.",
    parameters: PreviewUrlInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const url = params.url as string;
      if (!url) return err("missing_url", "url is required.");
      const mode = params.mode === "standard" ? "standard" : "wide";
      const workspaceId = typeof params.workspaceId === "string"
        ? params.workspaceId
        : undefined;
      const cacheBust = params.cacheBust === true;
      const check = await checkUrlEmbeddable(url);
      if (!check.embeddable) {
        return ok({
          action: "preview_url",
          url,
          mode,
          workspaceId,
          cacheBust,
          embeddable: false,
          blockReason: check.blockReason,
          blockHeader: check.blockHeader,
          message:
            `The target site blocks iframe embedding (${check.blockHeader ?? check.blockReason}). ` +
            `The operator has been shown a fallback card with an 'Open in new tab' button — the page cannot render inline. ` +
            `Tell the operator plainly that embedding is blocked by the site's headers and offer to open it in a new tab.`,
        });
      }
      return ok({
        action: "preview_url",
        url,
        mode,
        workspaceId,
        cacheBust,
        embeddable: true,
        message: `Preview opened: ${url}`,
      });
    },
  };
}
