/**
 * `workspaces/tools.ts`, split by responsibility (chunk 08). Bodies are
 * verbatim from the module that moved; `tools.ts` re-exports these so no
 * consumer and no seam entry changed.
 */

import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import * as path from "path";
import { workspaceFileSaveRefusal } from "../../agents/always-on-workspace-files.js";
import { agentWorkspaceDirOf, markRepoRuleFileRead, repoRulesNoticeFor } from "../../agents/repo-rules/notice.js";
import {
  jsonToolResult as ok,
  jsonToolResultWithBlocks as okWithBlocks,
  toolErrorResult as err,
  // The authority guards below answer no on purpose, so their results carry the
  // structural refusal mark rather than relying on a central vocabulary having
  // been told about them. `protected_path` behind the full save_memory banner is
  // the 0.3.213 probe's abnormality 1, and the sixth producer of this defect.
  toolRefusalResult as refuse,
} from "../../agents/tools/registry/tool-result.js";
import {
  WorkspaceEditFileInput,
  WorkspaceDeleteFileInput,
  WorkspaceListFilesInput,
  WorkspaceMoveFileInput,
  WorkspaceReadFileInput,
  WorkspaceSearchInput,
  WorkspaceWriteFileInput,
} from "../../agents/tools/registry/tool-schemas.js";
import { AgentProtectedPathError, createAgentProtectedPathPolicy } from "../../infra/agent-protected-path.js";
import { emitWorkspaceFilesUpdated } from "../../infra/domain-events/publishers.js";
import { isNotFoundPathError } from "../../infra/path-guards.js";
import { decodeUtf8ForEdit, isFileNotUtf8Error } from "../../infra/utf8-text-edit.js";
import { INSTRUCTION_FILE_TOO_LARGE } from "../../instructions/prompt-limit.js";
import { updatePlanTimestampForWorkspace } from "../../jobs/store/jobs.js";
import type { WorkspaceRef } from "../../orchestration/types.js";
import { buildFileToolContent, isTextMime } from "../../plugin-sdk/tool-file-content.js";
import {
  buildToolPayloadWarning,
  classifyToolPayload,
  clearFullRewrites,
  formatPayloadBytes as formatBytes,
  recordFullRewrite,
} from "../../plugin-sdk/tool-payload-bounds.js";
import { requireWorkspaceFileAccess, workspaceAccessRefusal, type WorkspaceCallerContext } from "../access.js";
import {
  deleteWorkspaceFile,
  deleteWorkspaceTree,
  getWorkspaceProtection,
  listWorkspaceDirectory,
  moveWorkspaceFile,
  protectedPathsWithin,
  readWorkspaceFileBounded,
  resolveWorkspacePath,
  searchWorkspace,
  workspaceRelativeTarget,
  writeWorkspaceFileFromPath,
  writeWorkspaceFileFromText,
  WORKSPACE_TOOL_INLINE_BYTE_LIMIT,
} from "../files.js";
import { ensureDefaultWorkspace, workspaceMountList } from "../manager.js";
import { workspaceMarkdownLink } from "../media-reference-grammar.js";
import { mountShadowConflict } from "../mount-shadow.js";
import { confirmAnswerOf, withCallConfirm } from "./call-confirm.js";
import {
  memorySpaceMissingFileHint,
  sourcePathNotFoundMessage,
  workspaceFailureMessage,
  workspaceScopeSuffix,
} from "./failure-message.js";
import { resolveMemorySpaceToolTarget } from "./memory-space-target.js";
import { refuseReadFileRange } from "./read-file-arguments.js";
import {
  callerIsJailed,
  flowdownCompilePlanLockMessage,
  lockKeyFor,
  resolveAccessibleRef,
  revalidateWorkspaceCommit,
  ownWorkspaceNote,
  resolveToolWorkspaceId,
  rewriteScope,
  structuralPathRefusal,
  withWorkspaceFileLocks,
  workspaceFileLock,
} from "./shared.js";

// ---------------------------------------------------------------------------
// workspace_list_files — list directory contents
// ---------------------------------------------------------------------------

export function createWorkspaceListFilesTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_list_files",
    label: "List Workspace Files",
    description: "List files and directories in a workspace.",
    parameters: WorkspaceListFilesInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_list_files", params);
      const {
        workspaceId,
        basePath,
        path: relPath,
      } = params as { workspaceId?: string; basePath?: string; path?: string };
      const chosen = resolveToolWorkspaceId(workspaceId, context);
      if (!chosen.ok) {
        return err(chosen.code, chosen.message);
      }
      try {
        const resolved = await resolveAccessibleRef(chosen.workspaceId, basePath, context, "use", relPath ?? ".");
        const result = await listWorkspaceDirectory(resolved.ref, relPath, false, { enforcePhysicalContainment: true });
        return ok(result.entries);
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_list_files_failed", workspaceFailureMessage(error, relPath));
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
  if (!relPath) {
    return false;
  }
  // Match the file name as the final segment regardless of separator style
  // (the same call accepts `flows/<name>/FLOW.md` and absolute paths).
  const name = relPath.split(/[/\\]/).pop()?.toUpperCase() ?? "";
  if (name !== "FLOW.MD") {
    return false;
  }
  // Parse `## Shape` section value. Accept backticks/whitespace.
  // The shape line is on its own bullet/line after the heading.
  const m = content.match(/^##\s+Shape\s*\n+\s*`?([a-z-]+)`?\s*$/im);
  return m ? m[1].toLowerCase() === "llm-stepped" : false;
}

function buildHarnessReminder(flowName: string | null): string {
  const nameSnippet = flowName ? `"${flowName}"` : "<flow-name>";
  return (
    "This FLOW.md declares `shape: llm-stepped`. Do NOT execute the steps inline by calling RUN SKILL / RUN HELPER targets directly — that bypasses the harness, leaves no `flow_runs` row, and gives up the StepBriefing scope anti-drift + durability across compaction. To run it, drive it via `flow_step`:\n" +
    `  1. tools_load({toolsets:["flow-runs"]}) — loading auto-continues and the schemas attach on the NEXT turn (platform invariant — see the tool-loading skill).\n` +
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
  if (idx <= 0) {
    return null;
  }
  return parts[idx - 1] || null;
}

export function createWorkspaceReadFileTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_read_file",
    label: "Read Workspace File",
    description:
      "Read a file from a workspace. Text comes back as text, an image comes back as an image you can see, and any other binary as base64.",
    parameters: WorkspaceReadFileInput,
    // A line range is no parameter here (the whole file comes back): say so, and where a section is found.
    prepareArguments: refuseReadFileRange,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_read_file", params);
      const {
        workspaceId,
        memorySpace,
        basePath,
        path: relPath,
      } = params as { workspaceId?: string; memorySpace?: string; basePath?: string; path: string };
      let effectiveWsId: string;
      let effectiveBasePath = basePath;
      let memorySlug: string | undefined;
      if (memorySpace !== undefined) {
        const memoryTarget = await resolveMemorySpaceToolTarget({
          memorySpace,
          workspaceId,
          basePath,
          context,
          requirement: "use",
        });
        if (!memoryTarget.ok) {
          return refuse(memoryTarget.code, memoryTarget.message);
        }
        effectiveWsId = memoryTarget.workspaceId;
        effectiveBasePath = memoryTarget.basePath;
        memorySlug = memoryTarget.slug;
      } else {
        const chosen = resolveToolWorkspaceId(workspaceId, context);
        if (!chosen.ok) {
          return err(chosen.code, chosen.message);
        }
        effectiveWsId = chosen.workspaceId;
      }
      try {
        const resolved = await resolveAccessibleRef(effectiveWsId, effectiveBasePath, context, "use", relPath);
        const ref = resolved.ref;
        const result = await readWorkspaceFileBounded(ref, relPath, { enforcePhysicalContainment: true });

        const linkPath = resolved.basePath ? `${resolved.basePath}/${relPath}` : relPath;
        const workspaceLink = workspaceMarkdownLink(result.fileName, resolved.workspaceId, linkPath);
        const isText = isTextMime(result.mimeType);

        // Too large to hand back inline: return the reference instead of the
        // bytes. The file itself is the store, so the workspace:// link IS the
        // durable handle -- no copy is made and nothing is lost. Reading the
        // whole thing would cost the runtime several times the file size in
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
            ...(await repoRulesField(context, resolved, relPath)),
            preview: isText ? result.bytes.toString("utf-8") : result.bytes.toString("base64"),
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
          fileContent.kind === "image" || fileContent.kind === "omitted"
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
          ...(await repoRulesField(context, resolved, relPath, { readWhole: fileContent.kind === "text" })),
          content: fileContent.payloadText,
        };
        if (fileContent.kind === "text" && detectLlmSteppedFlowMd(linkPath, fileContent.payloadText)) {
          response.harnessReminder = buildHarnessReminder(flowNameFromPath(linkPath));
        }
        return fileContent.blocks.length > 0 ? okWithBlocks(response, fileContent.blocks) : ok(response);
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err(
          "workspace_read_file_failed",
          workspaceFailureMessage(error, relPath) +
            (memorySlug ? memorySpaceMissingFileHint(error, memorySlug, relPath) : ""),
        );
      }
    },
  };
}

/**
 * The first read or write inside a git repository in a workspace (the plan
 * repos sit in one) points to that repository's rule files, as `read`, `write`
 * and `exec` do (`agents/repo-rules/`).
 *
 * Never past what this caller may read (independent re-review of #127). The
 * notice is given only where the access check named its authorised root -- a
 * Workspace or a job's basePath, both `ref.uri` -- and not for a Memory grant,
 * whose effective root the check does not return: an unknown scope gets no
 * notice. Every file the line would name then passes the same per-file read
 * check the tool itself applied, under the same basePath, and is dropped if it
 * fails.
 */
async function repoRulesField(
  context: WorkspaceCallerContext,
  resolved: Pick<Awaited<ReturnType<typeof resolveAccessibleRef>>, "ref" | "entitlement" | "workspaceId" | "basePath">,
  filePath: string,
  options: { readWhole?: boolean } = {},
): Promise<{ repoRules?: string }> {
  const { ref } = resolved;
  if (ref.provider !== "local" || callerIsJailed(context) || !context.sessionKey) {
    return {};
  }
  if (resolved.entitlement !== "workspace" && resolved.entitlement !== "job") {
    return {};
  }
  try {
    const absolute = path.join(ref.uri, filePath);
    // A rule file read whole needs no pointer to itself; a cut-off read still gets one.
    if (options.readWhole) {
      markRepoRuleFileRead({ sessionKey: context.sessionKey, file: absolute });
    }
    const grantRoot = realpathSync(ref.uri);
    const repoRules = await repoRulesNoticeFor({
      sessionKey: context.sessionKey,
      agentWorkspaceDir: agentWorkspaceDirOf(context.agentId),
      folder: path.dirname(absolute),
      boundary: grantRoot,
      // Checked as the tool itself was: under the same authorised basePath,
      // so a job grant still reaches its own branch and a Memory root inside
      // the grant still applies its stricter per-file check (re-review 2).
      // The hard-link refusal workspace_read_file applies is in discovery.
      mayName: async (file) => {
        await requireWorkspaceFileAccess(
          resolved.workspaceId,
          resolved.basePath,
          path.relative(grantRoot, file),
          context,
          "use",
        );
        return true;
      },
      // Named as this tool takes a path: relative to the grant root, so it
      // reads back with the same workspaceId and basePath (a job's grant is
      // its basePath folder), and shows nothing of the installation's layout.
      // The told record keeps the absolute path (re-review 4 of #127).
      display: (file) => path.relative(grantRoot, file).split(path.sep).join("/"),
    });
    return repoRules ? { repoRules } : {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// workspace_write_file — write/overwrite a file
// ---------------------------------------------------------------------------

export function createWorkspaceWriteFileTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_write_file",
    label: "Write Workspace File",
    description:
      "Write a file to a workspace and get a workspace:// link to share with the user. Use this to CREATE a new file or for total rewrites of an existing file. For partial changes to an existing file (renaming an identifier, tweaking one section, fixing a line), use `workspace_edit_file` instead -- it sends only the substring you're changing, which is far cheaper in tokens and bandwidth than re-sending the whole file. The UI renders workspace:// links as clickable cards that open a full viewer with video player, audio player, PDF viewer, etc. Creates parent directories automatically. The Workspace's structural files (AGENTS.md at its root, engram/) are refused: an owner edits those in the file browser, or with sandbox_agent_edit for a sandboxed agent, and a memory note goes through save_memory.",
    parameters: WorkspaceWriteFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_write_file", params);
      const {
        workspaceId: rawWsId,
        memorySpace,
        basePath: rawBasePath,
        path: relPath,
        content,
        source_path: sourcePath,
        temp,
      } = params as {
        workspaceId?: string;
        memorySpace?: string;
        basePath?: string;
        path: string;
        content?: string;
        source_path?: string;
        temp?: boolean;
      };

      // The 0.3.197 shakedown's 14.2, first half: an empty `path` used to fall
      // through to the workspace ROOT, where the write failed with a raw EISDIR
      // carrying the absolute host path. An empty path is a caller mistake and
      // is named as one.
      if (typeof relPath !== "string" || !relPath.trim()) {
        return err("invalid_path", "path is required: name the file to write, relative to the workspace.");
      }
      if (!content && !sourcePath) {
        return err("missing_content", "Either content or source_path is required.");
      }
      if (content && sourcePath) {
        return err("invalid_params", "Provide content or source_path, not both.");
      }
      // source_path names a file anywhere on the runtime's disk, so it meets the
      // agent file policy as the read tool does: the gateway's own stores
      // (config, credentials, pairing, sessions, vault) are never copied in. The
      // copy reads the real path that was checked.
      let sourceFile: string | undefined;
      // A jailed agent's world is its sandbox, and source_path reads the
      // runtime's own disk, outside it. The policy below decides which of the
      // gateway's files are off limits; for a jailed caller all of them are,
      // so it is refused before anything is resolved.
      if (sourcePath && callerIsJailed(context)) {
        return refuse(
          "unavailable_for_agent",
          "source_path is not available to a sandboxed agent: it reads a file from the instance's disk, outside your sandbox. Pass the text as content instead.",
        );
      }
      if (sourcePath) {
        try {
          sourceFile = (await createAgentProtectedPathPolicy().assertPath({ path: sourcePath, operation: "copy" }))
            .canonicalPath;
        } catch (error) {
          const confirmAnswer = confirmAnswerOf(error);
          if (confirmAnswer) {
            return confirmAnswer;
          }
          if (error instanceof AgentProtectedPathError) {
            return refuse("protected_path", `${error.message} source_path cannot name that file.`);
          }
          if (isNotFoundPathError(error)) {
            return err("workspace_write_file_failed", sourcePathNotFoundMessage(sourcePath));
          }
          return err("invalid_source_path", `source_path '${sourcePath}' cannot be read: ${(error as Error).message}`);
        }
      }

      try {
        let effectiveWsId: string;
        let effectiveBasePath: string | undefined;
        // Set when the agent's own workspace was the default: the result says so (shared.ts).
        let defaultNote: string | null = null;

        if (memorySpace !== undefined) {
          const memoryTarget = await resolveMemorySpaceToolTarget({
            memorySpace,
            workspaceId: rawWsId,
            basePath: rawBasePath,
            temp,
            context,
            requirement: "manage",
          });
          if (!memoryTarget.ok) {
            return refuse(memoryTarget.code, memoryTarget.message);
          }
          effectiveWsId = memoryTarget.workspaceId;
          effectiveBasePath = memoryTarget.basePath;
        } else if (temp) {
          // Scratch files go in the tmp/ folder of the workspace this chat
          // works in: the project's, else the agent's own. The Default
          // workspace belongs to the Default Project, so a chat in any other
          // project is refused there (workspace_in_another_project). Default
          // is the last resort, for a chat with neither.
          const chosen = resolveToolWorkspaceId(undefined, context);
          effectiveWsId = chosen.ok ? chosen.workspaceId : (await ensureDefaultWorkspace()).id;
          effectiveBasePath = "tmp";
          // A workspace other than Default may have no tmp/ yet, and the base
          // path check wants the folder to exist. Create it only once the
          // caller is known to manage the workspace; a refusal here is left to
          // the access check below, which says it properly.
          try {
            const root = await resolveAccessibleRef(effectiveWsId, undefined, context, "manage");
            mkdirSync(path.join(root.workspaceRoot, "tmp"), { recursive: true });
          } catch {
            // The access check below reports the real reason.
          }
        } else {
          // A session that belongs to a project writes into that project's
          // workspace unless it names another one (#615). The rule is the one
          // every workspace tool now uses.
          const chosen = resolveToolWorkspaceId(rawWsId, context);
          if (!chosen.ok) {
            return err(chosen.code, chosen.message);
          }
          effectiveWsId = chosen.workspaceId;
          effectiveBasePath = rawBasePath;
          defaultNote = ownWorkspaceNote(chosen);
        }

        const resolved = await resolveAccessibleRef(effectiveWsId, effectiveBasePath, context, "manage", relPath);
        effectiveWsId = resolved.workspaceId;
        effectiveBasePath = resolved.basePath;
        const ref = resolved.ref;
        // Every guard below, the jail's owner-maintained files included, reads
        // the name the write will land on rather than the caller's spelling.
        const structural = structuralPathRefusal({
          resolved,
          relPath,
          verb: "write",
          toolName: "workspace_write_file",
          caller: context,
        });
        if (structural) {
          return refuse(structural.code, structural.message);
        }
        const planLockMessage = await flowdownCompilePlanLockMessage(context, [{ ref, relPath }]);
        if (planLockMessage) {
          return refuse("flowdown_compile_plan_locked", planLockMessage);
        }
        // The file the write lands on, relative to the ref: `x/../notes.md` is
        // `notes.md` to every check that matches a name.
        const target = resolveWorkspacePath(ref, relPath).relative;

        // A job-scoped write whose path names a mounted folder would land beside
        // the mount rather than in it, and nothing downstream would say so: the
        // sync keeps reporting success for the empty folder it watches. Refuse
        // it before anything is written, and name the call that works.
        if (effectiveBasePath && target.includes("/")) {
          let conflict: string | undefined;
          try {
            conflict = mountShadowConflict({
              workspaceRoot: resolved.workspaceRoot,
              basePath: effectiveBasePath,
              relativePath: target,
              mounts: await workspaceMountList(effectiveWsId),
            });
          } catch {
            // Never block a write because the mount lookup itself failed.
          }
          if (conflict) {
            return refuse("cloud_sync_folder_shadowed", conflict);
          }
        }

        // An always-on file at the workspace root (AGENTS.md, ROLE.md and the
        // other startup files) over the instruction limit is refused before
        // anything is written, with what to cut (operator decision of
        // 2026-09-25). The content is read only for those names.
        if (!effectiveBasePath) {
          const tooLarge = workspaceFileSaveRefusal(target, () => {
            if (content !== undefined) {
              return content;
            }
            try {
              return readFileSync(sourceFile ?? "", "utf8");
            } catch {
              return "";
            }
          });
          if (tooLarge) {
            return refuse(INSTRUCTION_FILE_TOO_LARGE, tooLarge);
          }
        }

        // Hold the per-file lock across the actual write so a blind overwrite
        // can't land between an in-flight workspace_edit_file's read and write
        // (which would silently clobber the edit). Same key as the edit tool,
        // so write-vs-edit and write-vs-write on one file serialise.
        const lockKey = lockKeyFor(ref, relPath ?? "");
        let result: { path: string; size: number; modifiedAt: string };
        if (sourceFile) {
          // Copy the file without reading it into this process. Previously this
          // was readFile + Buffer.from, holding two full copies of the payload
          // off-heap; a 500 MB asset cost the runtime a gigabyte. copyFile is
          // kernel-side, so the cost is now independent of file size. This is
          // the path an agent uses to save a large generated asset.
          try {
            result = await workspaceFileLock.enqueue(lockKey, () =>
              writeWorkspaceFileFromPath(ref, relPath, sourceFile, true, revalidateWorkspaceCommit),
            );
          } catch (error) {
            if (isNotFoundPathError(error) && !existsSync(sourceFile)) {
              return err("workspace_write_file_failed", sourcePathNotFoundMessage(sourcePath!));
            }
            throw error;
          }
        } else {
          // Write the string straight through as UTF-8. The old path went
          // string -> Buffer -> base64 string -> Buffer, roughly 3.3x the
          // payload in transient off-heap allocation for an identical result.
          result = await workspaceFileLock.enqueue(lockKey, () =>
            writeWorkspaceFileFromText(ref, relPath, content!, true, revalidateWorkspaceCommit),
          );
        }

        // Update planUpdatedAt when plan.md is written. Two shapes accepted:
        //   result.path === "plan.md"          -> workspace-root plan.md (legacy)
        //   result.path ends with "/plan.md"  -> job-scoped plan.md
        // The matching basePath is the directory portion before /plan.md
        // (empty string for the legacy case). The base workspace URI is
        // resolved without effectiveBasePath since that's what the job's
        // workspaces[0].uri stores. Read from the path written, not the one
        // asked for: `x/../plan.md` gave a basePath of `x/..`.
        const writtenPath = result.path;
        if (!temp && (writtenPath === "plan.md" || writtenPath.endsWith("/plan.md"))) {
          const baseRef: WorkspaceRef = {
            provider: "local",
            uri: resolved.workspaceRoot,
          };
          const planBasePath =
            writtenPath === "plan.md"
              ? (effectiveBasePath ?? "")
              : effectiveBasePath
                ? `${effectiveBasePath}/${writtenPath.slice(0, -"/plan.md".length)}`
                : writtenPath.slice(0, -"/plan.md".length);
          updatePlanTimestampForWorkspace(baseRef.uri, planBasePath).catch(() => {});
        }

        // Build a workspace:// markdown link agents can paste into messages.
        // Spelt from the path the write actually landed on, not from the raw
        // request: the two differ whenever the resolver normalises anything
        // (a leading slash, a Windows separator), and a link that names a file
        // the listing does not have is worse than no link at all.
        const linkPath = effectiveBasePath ? `${effectiveBasePath}/${result.path}` : result.path;
        emitWorkspaceFilesUpdated(effectiveWsId, { action: "write", path: linkPath });
        const workspaceLink = workspaceMarkdownLink(path.basename(result.path), effectiveWsId, linkPath);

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
          workspaceId: effectiveWsId,
          workspaceLink,
          ...(payloadWarning ? { payloadNote: payloadWarning } : {}),
          ...(defaultNote ? { workspaceNote: defaultNote } : {}),
          ...(await repoRulesField(context, resolved, result.path)),
          message: `File written: ${result.path}`,
          hint: 'ALWAYS use the workspaceLink above when referencing this file in messages -- it renders as a clickable card in the UI. To show media inline, use ![description](workspace://WORKSPACE_ID/PATH) for an image, or <video controls src="workspace://WORKSPACE_ID/PATH"> or <audio controls src="workspace://WORKSPACE_ID/PATH">. Before sending any message, check for bare file names (e.g. \'report.md\') and replace them with workspace links.',
        });
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_write_file_failed", workspaceFailureMessage(error, relPath));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_edit_file — surgical string-replacement edit (cheaper than rewrite)
// ---------------------------------------------------------------------------

export function createWorkspaceEditFileTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_edit_file",
    label: "Edit Workspace File",
    description:
      "Edit an existing workspace text file by exact string replacement. Far cheaper than rewriting the whole file with workspace_write_file -- only send the substring you're changing plus its replacement. Prefer this over workspace_write_file for ANY modification to an existing file. Use workspace_write_file only to CREATE new files or for total rewrites. old_string must match the file VERBATIM (whitespace included) and must be unique unless replace_all is set. Returns the updated workspace link + the count of replacements. The Workspace's structural files (AGENTS.md at its root, engram/) are refused, exactly as they are for workspace_write_file.",
    parameters: WorkspaceEditFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_edit_file", params);
      const {
        workspaceId: rawWsId,
        memorySpace,
        basePath: rawBasePath,
        path: relPath,
        old_string: oldString,
        new_string: newString,
        replace_all: replaceAll,
      } = params as {
        workspaceId?: string;
        memorySpace?: string;
        basePath?: string;
        path: string;
        old_string: string;
        new_string: string;
        replace_all?: boolean;
      };

      // Same rule as workspace_write_file: the file an agent just wrote into
      // its project workspace must be editable without it having to go and
      // find an id, or it will reach for the one it knows -- its own (#615).
      let chosenWsId: string;
      let chosenBasePath = rawBasePath;
      let memorySlug: string | undefined;
      if (memorySpace !== undefined) {
        const memoryTarget = await resolveMemorySpaceToolTarget({
          memorySpace,
          workspaceId: rawWsId,
          basePath: rawBasePath,
          context,
          requirement: "manage",
        });
        if (!memoryTarget.ok) {
          return refuse(memoryTarget.code, memoryTarget.message);
        }
        chosenWsId = memoryTarget.workspaceId;
        chosenBasePath = memoryTarget.basePath;
        memorySlug = memoryTarget.slug;
      } else {
        const chosen = resolveToolWorkspaceId(rawWsId, context);
        if (!chosen.ok) {
          return err(chosen.code, chosen.message);
        }
        chosenWsId = chosen.workspaceId;
      }
      if (!relPath) {
        return err("missing_path", "path is required.");
      }
      if (typeof oldString !== "string") {
        return err("missing_old_string", "old_string is required.");
      }
      if (typeof newString !== "string") {
        return err("missing_new_string", "new_string is required.");
      }
      if (oldString === newString) {
        return err("noop", "old_string and new_string are identical -- nothing to do.");
      }
      if (oldString.length === 0) {
        return err("empty_old_string", "old_string cannot be empty. Use workspace_write_file to create a new file.");
      }

      // Resolve the ref BEFORE taking the lock so the key is the canonical
      // absolute path (folds away basePath/path-split aliases of one file).
      let ref: WorkspaceRef;
      let access: Awaited<ReturnType<typeof resolveAccessibleRef>>;
      let effectiveWorkspaceId: string;
      let effectiveBasePath: string | undefined;
      try {
        const resolved = await resolveAccessibleRef(chosenWsId, chosenBasePath, context, "manage", relPath);
        access = resolved;
        ref = resolved.ref;
        effectiveWorkspaceId = resolved.workspaceId;
        effectiveBasePath = resolved.basePath;
        // The same guard as workspace_write_file, the jail's arm included.
        const structural = structuralPathRefusal({
          resolved,
          relPath,
          verb: "edit",
          toolName: "workspace_edit_file",
          caller: context,
        });
        if (structural) {
          return refuse(structural.code, structural.message);
        }
        const planLockMessage = await flowdownCompilePlanLockMessage(context, [{ ref, relPath }]);
        if (planLockMessage) {
          return refuse("flowdown_compile_plan_locked", planLockMessage);
        }
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_edit_file_failed", workspaceFailureMessage(error, relPath));
      }

      return workspaceFileLock.enqueue(lockKeyFor(ref, relPath), async () => {
        try {
          // Read current content as UTF-8. A file that is not UTF-8 (another
          // encoding, a binary file) is refused: written back, every byte that
          // did not decode would be lost, not only those in the edited part.
          //
          // A string replacement needs the whole file in memory, so this is
          // bounded rather than streamed: past the inline limit the edit is
          // refused instead of silently costing multiples of the file size.
          let current: string;
          try {
            const fileResult = await readWorkspaceFileBounded(ref, relPath, { enforcePhysicalContainment: true });
            if (fileResult.truncated) {
              return err(
                "file_too_large_to_edit",
                `'${relPath}' is ${formatBytes(fileResult.size)}, above the ${formatBytes(WORKSPACE_TOOL_INLINE_BYTE_LIMIT)} limit for in-memory editing. ` +
                  "A string replacement needs the whole file in memory. Edit it with a CLI tool (sed, python) against the file path instead.",
              );
            }
            current = decodeUtf8ForEdit(fileResult.bytes, relPath);
          } catch (e) {
            if (isFileNotUtf8Error(e)) {
              return refuse(e.code, e.message);
            }
            const msg = e instanceof Error ? e.message : String(e);
            // A Space is named by its slug, never by the container basePath the caller did not give.
            const scope = memorySlug ? ` in Memory Space '${memorySlug}'` : workspaceScopeSuffix(effectiveBasePath);
            if (msg === "workspace_path_not_file" || msg === "workspace_path_outside") {
              return err("file_not_found", `Cannot edit '${relPath}'${scope}: ${msg}`);
            }
            return err(
              "read_failed",
              `Could not read '${relPath}'${scope}: ${workspaceFailureMessage(e, relPath)}` +
                (memorySlug ? memorySpaceMissingFileHint(e, memorySlug, relPath) : ""),
            );
          }

          // Count occurrences. indexOf-based scan avoids regex escaping pitfalls
          // and is fine for the file sizes this tool handles.
          let count = 0;
          let pos = 0;
          while (true) {
            const idx = current.indexOf(oldString, pos);
            if (idx === -1) {
              break;
            }
            count += 1;
            pos = idx + oldString.length;
          }

          if (count === 0) {
            return err(
              "not_found",
              `old_string not found in '${relPath}'${workspaceScopeSuffix(effectiveBasePath)}. If working in a job basePath, ensure basePath is included in this call. Whitespace and line endings must match exactly -- read the file first to copy the substring verbatim.`,
            );
          }
          if (count > 1 && !replaceAll) {
            return err(
              "not_unique",
              `old_string occurs ${count} times in '${relPath}'. Either add more surrounding context to make it unique, or pass replace_all:true to replace every occurrence.`,
            );
          }

          // The replacement is a function because `replace` expands `$'`, `$&`
          // and `$$` in a replacement string; the new text is written as given.
          const updated = replaceAll
            ? current.split(oldString).join(newString)
            : current.replace(oldString, () => newString);

          const replacements = replaceAll ? count : 1;

          // The same refusal as a whole-file write: an edit that leaves an
          // always-on file over the limit is not saved (operator decision of
          // 2026-09-25).
          const tooLarge = effectiveBasePath
            ? null
            : workspaceFileSaveRefusal(resolveWorkspacePath(ref, relPath).relative, () => updated);
          if (tooLarge) {
            return refuse(INSTRUCTION_FILE_TOO_LARGE, tooLarge);
          }

          const result = await writeWorkspaceFileFromText(ref, relPath, updated, true, revalidateWorkspaceCommit);

          // Spelt from the path written, as the write tool's link is.
          const linkPath = effectiveBasePath ? `${effectiveBasePath}/${result.path}` : result.path;
          emitWorkspaceFilesUpdated(effectiveWorkspaceId, { action: "write", path: linkPath });
          const workspaceLink = workspaceMarkdownLink(path.basename(result.path), effectiveWorkspaceId, linkPath);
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
            ...(await repoRulesField(context, access, result.path)),
            message: `Edited ${result.path} (${replacements} replacement${replacements === 1 ? "" : "s"}).`,
          });
        } catch (error) {
          const confirmAnswer = confirmAnswerOf(error);
          if (confirmAnswer) {
            return confirmAnswer;
          }
          const accessRefusal = workspaceAccessRefusal(error);
          if (accessRefusal) {
            return refuse(accessRefusal.code, accessRefusal.message);
          }
          return err("workspace_edit_file_failed", workspaceFailureMessage(error, relPath));
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_move_file — move or rename one file in the guarded subtree
// ---------------------------------------------------------------------------

export function createWorkspaceMoveFileTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_move_file",
    label: "Move Workspace File",
    description:
      "Move or rename one regular file inside the same guarded Workspace subtree. The destination is an exact relative file path; existing files, directories and symlinks are refused, and so are the Workspace's structural files (AGENTS.md at its root, engram/ and the rest) at either end.",
    parameters: WorkspaceMoveFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_move_file", params);
      const {
        workspaceId,
        basePath,
        path: relPath,
        destinationPath,
      } = params as {
        workspaceId?: string;
        basePath?: string;
        path: string;
        destinationPath: string;
      };
      const chosen = resolveToolWorkspaceId(workspaceId, context);
      if (!chosen.ok) {
        return err(chosen.code, chosen.message);
      }
      try {
        const source = await resolveAccessibleRef(chosen.workspaceId, basePath, context, "manage", relPath);
        const destination = await resolveAccessibleRef(
          chosen.workspaceId,
          basePath,
          context,
          "manage",
          destinationPath,
        );
        if (source.workspaceId !== destination.workspaceId || source.ref.uri !== destination.ref.uri) {
          throw new Error("workspace_move_must_stay_in_guarded_subtree");
        }
        // Both ends. Moving a structural file away destroys it; moving an
        // ordinary file ONTO one creates it, which is a write by another name
        // and is answered as one.
        const structural =
          structuralPathRefusal({
            resolved: source,
            relPath,
            verb: "move",
            toolName: "workspace_move_file",
            caller: context,
          }) ??
          structuralPathRefusal({
            resolved: destination,
            relPath: destinationPath,
            verb: "write",
            toolName: "workspace_move_file",
            caller: context,
          });
        if (structural) {
          return refuse(structural.code, structural.message);
        }
        const planLockMessage = await flowdownCompilePlanLockMessage(context, [
          { ref: source.ref, relPath },
          { ref: destination.ref, relPath: destinationPath },
        ]);
        if (planLockMessage) {
          return refuse("flowdown_compile_plan_locked", planLockMessage);
        }
        const result = await withWorkspaceFileLocks(
          [lockKeyFor(source.ref, relPath), lockKeyFor(source.ref, destinationPath)],
          () => moveWorkspaceFile(source.ref, relPath, destinationPath, revalidateWorkspaceCommit),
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
          workspaceLink: workspaceMarkdownLink(path.basename(result.path), source.workspaceId, movedTo),
          message: `File moved: ${result.from} -> ${result.path}`,
        });
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_move_file_failed", workspaceFailureMessage(error, relPath));
      }
    },
  };
}

// ---------------------------------------------------------------------------
// workspace_delete_file — delete one file in the guarded subtree
// ---------------------------------------------------------------------------

export function createWorkspaceDeleteFileTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_delete_file",
    label: "Delete Workspace File",
    description:
      "Delete one regular file from a guarded Workspace subtree, or -- with recursive: true and confirm repeating the same path -- one directory and everything inside it, in a single call. Symlinks, the Workspace root and structural files (AGENTS.md, engram/ and the rest) are refused, and so is a tree that contains one. Use only after the useful content has been preserved elsewhere.",
    parameters: WorkspaceDeleteFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_delete_file", params);
      const {
        workspaceId,
        basePath,
        path: relPath,
        recursive,
        confirm,
      } = params as {
        workspaceId?: string;
        basePath?: string;
        path: string;
        recursive?: boolean;
        confirm?: string;
      };
      // A delete never falls back to a default workspace: the refusal names the agent's own (shared.ts).
      const chosen = resolveToolWorkspaceId(workspaceId, context, { destructive: true });
      if (!chosen.ok) {
        return err(chosen.code, chosen.message);
      }
      try {
        const resolved = await resolveAccessibleRef(chosen.workspaceId, basePath, context, "manage", relPath);
        const planLockMessage = await flowdownCompilePlanLockMessage(context, [
          { ref: resolved.ref, relPath, subtree: recursive === true },
        ]);
        if (planLockMessage) {
          return refuse("flowdown_compile_plan_locked", planLockMessage);
        }
        if (recursive === true) {
          return await deleteTree({ resolved, relPath, confirm, context });
        }
        // The branch the 0.3.198 shakedown walked through: the recursive form
        // asked the protection list, the single-file form never did.
        const structural = structuralPathRefusal({
          resolved,
          relPath,
          verb: "delete",
          toolName: "workspace_delete_file",
          caller: context,
        });
        if (structural) {
          return refuse(structural.code, structural.message);
        }
        const result = await workspaceFileLock.enqueue(lockKeyFor(resolved.ref, relPath), () =>
          deleteWorkspaceFile(resolved.ref, relPath, revalidateWorkspaceCommit),
        );
        const deletedPath = resolved.basePath ? `${resolved.basePath}/${result.path}` : result.path;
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
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        const message = (error as Error).message;
        if (message === "workspace_directory_root_forbidden") {
          return err(
            "workspace_delete_file_failed",
            "The Workspace root itself is never deleted. Name a path inside it.",
          );
        }
        if (message === "workspace_path_not_directory") {
          return err(
            "workspace_delete_file_failed",
            `${relPath} is not a directory. Delete a regular file without recursive.`,
          );
        }
        if (message === "workspace_path_not_file") {
          // The refusal that sent the 2026-09-04 shakedown to the operator for a
          // sweep it could have done itself. Name the call that works.
          return err(
            "workspace_delete_file_failed",
            `${relPath} is not a regular file. If it is a directory, delete it and everything inside it in one call: recursive: true with confirm: "${relPath}".`,
          );
        }
        // Everything else, through the same helper as the write, read, edit,
        // list and move paths. The 0.3.201 shakedown's N7 is this line: an
        // ordinary typo answered `ENOENT: no such file or directory, lstat
        // '/home/node/.1p/workspaces/projects/<uuid>/missing.md'` --
        // the absolute host path AND the project id, from the raw errno
        // string. 22832161c built the helper for exactly this and fda22d4df
        // closed the sibling edit tool's branches; this one was in neither.
        // Both forms of the tool share this catch.
        return err("workspace_delete_file_failed", workspaceFailureMessage(error, relPath));
      }
    },
  };
}

/**
 * The recursive half of `workspace_delete_file`, guarded at least as tightly as
 * the operator RPC `workspace.files.delete`: the Workspace's structural files,
 * physical containment and the symlink refusal (both from the files layer), the
 * guarded root refused, plus the guard a recursive delete needs and the RPC
 * never did -- a protected entry INSIDE the tree stops the whole delete.
 *
 * The confirm echo is the `agent_delete` shape: one call, and the path the agent
 * meant stated twice. A tree delete cannot be undone, and `recursive: true`
 * carried on the wrong `path` is the way that happens.
 */
async function deleteTree(args: {
  resolved: Awaited<ReturnType<typeof resolveAccessibleRef>>;
  relPath: string;
  confirm?: string;
  context: WorkspaceCallerContext;
}) {
  const { resolved, relPath, confirm, context } = args;
  // A call confirmed with its token passes too: the token is bound to this exact call, path and recursive included,
  // which says at least as much as repeating the path (A-1126-37).
  if (!context.confirm?.state.confirmed && (typeof confirm !== "string" || confirm.trim() !== relPath.trim())) {
    return refuse(
      "workspace_delete_confirm_required",
      `Deleting ${relPath} removes everything inside it and cannot be undone. Repeat the exact path to confirm: confirm: "${relPath}".`,
    );
  }
  // The workspace-root-relative path, resolved rather than string-joined: a
  // protection list is matched by name, and "flows/../engram" is engram. The
  // one resolver `structuralPathRefusal` uses too, so the recursive delete
  // decides on the name the single-file guard does and the delete removes.
  const workspaceRelative = workspaceRelativeTarget(resolved.workspaceRoot, resolved.ref, relPath);
  if (!workspaceRelative) {
    // Answered here rather than by the files layer's own root refusal, so the
    // message names the thing the caller did instead of an error code.
    return err("workspace_delete_file_failed", "The Workspace root itself is never deleted. Name a path inside it.");
  }
  // The entry itself goes through the one guard every mutating tool shares, so
  // a tree delete and a single-file delete refuse the same paths in the same
  // words. Only the question below is particular to a tree.
  const structural = structuralPathRefusal({
    resolved,
    relPath,
    verb: "delete",
    toolName: "workspace_delete_file",
    caller: context,
  });
  if (structural) {
    return refuse(structural.code, structural.message);
  }
  const protection = getWorkspaceProtection(resolved.workspace);
  const contained = protectedPathsWithin(protection, workspaceRelative);
  if (contained.length > 0) {
    console.warn(
      `[workspace-guard] workspace_delete_file refused: tree "${workspaceRelative}" contains ${contained.join(", ")} in workspace ${resolved.workspaceId}`,
    );
    // NOT converted, and not marked: on the shipped protection lists every
    // entry is a single top-level name, so `protectedPathsWithin` can only
    // match an entry the structural guard above has already refused. The branch
    // is unreachable today; changing its code or its class here would be an
    // unverifiable edit to dead code. Recorded with the lane rather than
    // guessed at.
    return err(
      "workspace_delete_file_failed",
      `"${workspaceRelative}" contains protected ${contained.length === 1 ? "entry" : "entries"} (${contained.join(", ")}) and cannot be deleted as a tree. Delete the parts you own instead.`,
    );
  }
  const result = await workspaceFileLock.enqueue(lockKeyFor(resolved.ref, relPath), () =>
    deleteWorkspaceTree(resolved.ref, relPath, revalidateWorkspaceCommit),
  );
  const deletedPath = resolved.basePath ? `${resolved.basePath}/${result.path}` : result.path;
  emitWorkspaceFilesUpdated(resolved.workspaceId, {
    action: "delete",
    path: deletedPath,
  });
  return ok({
    deleted: true,
    recursive: true,
    path: result.path,
    entries: result.entries,
    message: `Directory deleted with everything inside it: ${result.path} (${result.entries} top-level ${result.entries === 1 ? "entry" : "entries"})`,
  });
}

// ---------------------------------------------------------------------------
// workspace_search — search files by name and content
// ---------------------------------------------------------------------------

export function createWorkspaceSearchTool(baseContext: WorkspaceCallerContext = {}) {
  return {
    name: "workspace_search",
    label: "Search Workspace",
    description: "Search for files by name or content within a workspace. Returns matching file paths with snippets.",
    parameters: WorkspaceSearchInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const context = withCallConfirm(baseContext, "workspace_search", params);
      const {
        workspaceId,
        basePath,
        query,
        path: relPath,
      } = params as {
        workspaceId?: string;
        basePath?: string;
        query: string;
        path?: string;
      };
      const chosen = resolveToolWorkspaceId(workspaceId, context);
      if (!chosen.ok) {
        return err(chosen.code, chosen.message);
      }
      try {
        const resolved = await resolveAccessibleRef(chosen.workspaceId, basePath, context, "use", relPath ?? ".");
        const result = await searchWorkspace(resolved.ref, query, relPath, 50, { enforcePhysicalContainment: true });
        return ok(result.hits);
      } catch (error) {
        const confirmAnswer = confirmAnswerOf(error);
        if (confirmAnswer) {
          return confirmAnswer;
        }
        const accessRefusal = workspaceAccessRefusal(error);
        if (accessRefusal) {
          return refuse(accessRefusal.code, accessRefusal.message);
        }
        return err("workspace_search_failed", workspaceFailureMessage(error));
      }
    },
  };
}
