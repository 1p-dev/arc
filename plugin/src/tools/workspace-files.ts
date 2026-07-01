import * as fs from "fs/promises";
import * as path from "path";
import type { WorkspaceRef } from "../types.js";
import {
  ensureDefaultWorkspace,
  workspaceCreate,
  workspaceDelete,
  workspaceGet,
  workspaceList,
  workspaceUpdate,
} from "./workspace-manager.js";
import { emitWorkspaceFilesUpdated } from "../events/publishers.js";
import {
  listWorkspaceDirectory,
  readWorkspaceFileForDownload,
  searchWorkspace,
  writeWorkspaceFileFromBase64,
  writeWorkspaceFileFromBuffer,
} from "../workspace.js";
import {
  PanelCommandInput,
  PreviewUrlInput,
  WorkspaceEditFileInput,
  WorkspaceListFilesInput,
  WorkspacePreviewInput,
  WorkspaceReadFileInput,
  WorkspaceSearchInput,
  WorkspaceShowInput,
  WorkspaceWriteFileInput,
} from "../tool-schemas.js";
import { updatePlanTimestampForWorkspace } from "../registry.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

async function resolveRef(workspaceId: string, basePath?: string): Promise<WorkspaceRef> {
  const ws = await workspaceGet(workspaceId);
  if (!ws) throw new Error("workspace_not_found");
  const uri = basePath ? path.join(ws.localPath, basePath) : ws.localPath;
  return { provider: "local", uri };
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

// Shared by workspace_edit_file and workspace_write_file: a write and an edit
// racing on the same file must wait for each other, not just two edits.
const workspaceFileLock = createKeyedAsyncLock();

// Canonical lock key for a workspace file. resolveRef has already folded the
// basePath into ref.uri and workspaceGet resolves slug/UUID aliases to one
// localPath, so path.resolve collapses every basePath/path split that points
// at the same physical file onto a single key.
function lockKeyFor(ref: WorkspaceRef, relPath: string): string {
  return path.resolve(ref.uri, relPath);
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function err(code: string, message: string) {
  return { content: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }] };
}

// Text MIME prefixes that should be decoded to UTF-8 rather than returned as base64
const TEXT_MIME_PREFIXES = ["text/", "application/json", "application/xml", "application/javascript", "application/typescript", "application/yaml", "application/toml", "application/x-sh"];

function isTextMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return TEXT_MIME_PREFIXES.some((p) => lower.startsWith(p));
}

// ---------------------------------------------------------------------------
// workspace_list — list all workspaces
// ---------------------------------------------------------------------------

export function createWorkspaceListTool() {
  return {
    name: "workspace_list",
    label: "List Workspaces",
    description: "List all workspaces.",
    parameters: {},
    async execute() {
      try {
        const all = await workspaceList();
        const summary = all.map((ws) => ({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          localPath: ws.localPath,
          isDefault: ws.isDefault,
          agentId: ws.agentId || undefined,
          kind: ws.kind || "workspace",
          description: ws.description || undefined,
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

export function createWorkspaceGetTool() {
  return {
    name: "workspace_get",
    label: "Get Workspace",
    description:
      "Get details of a single workspace by ID. Returns name, path, type, and description.",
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
        const ws = await workspaceGet(workspaceId);
        if (!ws) return err("not_found", `Workspace ${workspaceId} not found.`);
        return ok({
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          localPath: ws.localPath,
          isDefault: ws.isDefault,
          agentId: ws.agentId || undefined,
          kind: ws.kind || "workspace",
          description: ws.description || undefined,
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

export function createWorkspaceDeleteTool() {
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
        const result = await workspaceDelete(workspaceId);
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

export function createWorkspaceUpdateTool() {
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
        const ws = await workspaceUpdate(workspaceId, { name, description });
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

export function createWorkspaceListFilesTool() {
  return {
    name: "workspace_list_files",
    label: "List Workspace Files",
    description: "List files and directories in a workspace.",
    parameters: WorkspaceListFilesInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path?: string };
      try {
        const ref = await resolveRef(workspaceId, basePath);
        const result = await listWorkspaceDirectory(ref, relPath, false);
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

export function createWorkspaceReadFileTool() {
  return {
    name: "workspace_read_file",
    label: "Read Workspace File",
    description:
      "Read a file from a workspace. Returns text content for text files, base64 for binary files.",
    parameters: WorkspaceReadFileInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path: string };
      try {
        const ref = await resolveRef(workspaceId, basePath);
        const result = await readWorkspaceFileForDownload(ref, relPath);

        let content: string;
        if (isTextMime(result.mimeType)) {
          // Decode base64 to UTF-8 text
          content = Buffer.from(result.contentBase64, "base64").toString("utf-8");
        } else {
          content = result.contentBase64;
        }

        const linkPath = basePath ? `${basePath}/${relPath}` : relPath;
        const workspaceLink = `[${result.fileName}](workspace://${workspaceId}/${linkPath})`;

        const response: Record<string, unknown> = {
          fileName: result.fileName,
          mimeType: result.mimeType,
          size: result.size,
          encoding: isTextMime(result.mimeType) ? "utf-8" : "base64",
          workspaceLink,
          content,
        };
        if (isTextMime(result.mimeType) && detectLlmSteppedFlowMd(linkPath, content)) {
          response.harnessReminder = buildHarnessReminder(flowNameFromPath(linkPath));
        }
        return ok(response);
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

export function createWorkspaceWriteFileTool(callerAgentId: string = "") {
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
      if (callerAgentId && relPath) {
        try {
          const { isAgentSandboxed } = await import("../agent-sandbox.js");
          if (isAgentSandboxed(callerAgentId) && isProtectedSandboxPath(relPath)) {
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
          if (!rawWsId) return err("missing_workspace_id", "workspaceId is required when temp is not set.");
          effectiveWsId = rawWsId;
          effectiveBasePath = rawBasePath;
        }

        const ref = await resolveRef(effectiveWsId, effectiveBasePath);

        // Hold the per-file lock across the actual write so a blind overwrite
        // can't land between an in-flight workspace_edit_file's read and write
        // (which would silently clobber the edit). Same key as the edit tool,
        // so write-vs-edit and write-vs-write on one file serialise.
        const lockKey = lockKeyFor(ref, relPath ?? "");
        let result: { path: string; size: number; modifiedAt: string };
        if (sourcePath) {
          const raw = await fs.readFile(sourcePath);
          result = await workspaceFileLock(lockKey, () =>
            writeWorkspaceFileFromBuffer(ref, relPath, Buffer.from(raw), true),
          );
        } else {
          const contentBase64 = Buffer.from(content!, "utf-8").toString("base64");
          result = await workspaceFileLock(lockKey, () =>
            writeWorkspaceFileFromBase64(ref, relPath, contentBase64, true),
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
          const baseRef = await resolveRef(effectiveWsId);
          const planBasePath = relPath === "plan.md"
            ? (effectiveBasePath ?? "")
            : (effectiveBasePath ? `${effectiveBasePath}/${relPath.slice(0, -"/plan.md".length)}` : relPath.slice(0, -"/plan.md".length));
          updatePlanTimestampForWorkspace(baseRef.uri, planBasePath).catch(() => {});
        }

        // Build a workspace:// markdown link agents can paste into messages
        const linkPath = effectiveBasePath ? `${effectiveBasePath}/${relPath}` : relPath;
        emitWorkspaceFilesUpdated(effectiveWsId, { action: "write", path: linkPath });
        const workspaceLink = `[${path.basename(relPath)}](workspace://${effectiveWsId}/${linkPath})`;

        return ok({
          path: result.path,
          size: result.size,
          modifiedAt: result.modifiedAt,
          workspaceLink,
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

export function createWorkspaceEditFileTool(callerAgentId: string = "") {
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

      if (!rawWsId) return err("missing_workspace_id", "workspaceId is required.");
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
      if (callerAgentId) {
        try {
          const { isAgentSandboxed } = await import("../agent-sandbox.js");
          if (isAgentSandboxed(callerAgentId) && isProtectedSandboxPath(relPath)) {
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
      try {
        ref = await resolveRef(rawWsId, rawBasePath);
      } catch (error) {
        return err("workspace_edit_file_failed", (error as Error).message);
      }

      return workspaceFileLock(lockKeyFor(ref, relPath), async () => {
        try {
          // Read current content. readWorkspaceFileForDownload returns base64
          // regardless of MIME -- decode as UTF-8 for editing. (Binary files are
          // out of scope for this tool; an edit on a binary file would corrupt
          // it on round-trip. We do not try to detect that here -- the agent
          // should only point this tool at text files.)
          let current: string;
          try {
            const fileResult = await readWorkspaceFileForDownload(ref, relPath);
            current = Buffer.from(fileResult.contentBase64, "base64").toString("utf-8");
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

          const contentBase64 = Buffer.from(updated, "utf-8").toString("base64");
          const result = await writeWorkspaceFileFromBase64(ref, relPath, contentBase64, true);

          const linkPath = rawBasePath ? `${rawBasePath}/${relPath}` : relPath;
          emitWorkspaceFilesUpdated(rawWsId, { action: "write", path: linkPath });
          const workspaceLink = `[${path.basename(relPath)}](workspace://${rawWsId}/${linkPath})`;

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
// workspace_search — search files by name and content
// ---------------------------------------------------------------------------

export function createWorkspaceSearchTool() {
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
        const ref = await resolveRef(workspaceId, basePath);
        const result = await searchWorkspace(ref, query, relPath, 50);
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

export function createWorkspaceShowTool() {
  return {
    name: "workspace_show",
    label: "Show Workspace",
    description: "Open the workspace file browser in the operator's UI.",
    parameters: WorkspaceShowInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const { workspaceId, basePath, path: relPath } = params as { workspaceId: string; basePath?: string; path?: string };
      try {
        const ws = await workspaceGet(workspaceId);
        if (!ws) return err("not_found", `Workspace ${workspaceId} not found.`);
        const effectivePath = basePath && relPath ? `${basePath}/${relPath}` : basePath || relPath || "";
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

export function createWorkspacePreviewTool() {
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
        const ws = await workspaceGet(workspaceId);
        if (!ws) return err("not_found", `Workspace ${workspaceId} not found.`);

        const effectivePath = basePath && relPath
          ? `${basePath}/${relPath}`
          : relPath;

        // Verify the file exists
        const fullPath = path.join(ws.localPath, effectivePath);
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
// (plugin/src/tool-schemas.ts). The schema enum gates the parameter via AJV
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
  "forge.set_field",
  "forge.add_skill",
  "forge.remove_skill",
  "forge.suggest",
  "forge.highlight",
  "forge.commit_request",
  "forge.gallery.filter",
  "forge.gallery.clear_filter",
  "forge.select_template",
  "forge.back_to_gallery",
  // `forge.start_building` is a legacy alias kept for older main agents
  // that may still try to call it -- it dispatches as a no-op client-side.
  "forge.start_building",
  // Generic visualiser opener: `panel.open` with a `tool` (e.g. "forge")
  // opens that visualiser in the right panel from ANY chat -- the same way
  // an agent surfaces a preview. This is how main "leads in" to the forge
  // catalogue without the old ?forge=gallery new-chat detour.
  "panel.open",
  "panel.close",
  "page.navigate",
]);

const FORGE_DRAFT_FIELDS = new Set([
  "id",
  "title",
  "name",
  "description",
  "domain",
  "roleBody",
  "emoji",
  "sandbox",
  "owner",
  "channel",
]);

const FORGE_HIGHLIGHT_SECTIONS = new Set([
  "identity",
  "title",
  "name",
  "purpose",
  "personality",
  "skills",
  "knowledge",
  "tools",
  "channel",
  "owner",
]);

export function createPanelCommandTool() {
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
      "Forge commands (only meaningful while the Forge pane is open). Three active modes: " +
      "gallery (browsing), preview (one tile with a Forge-this button), blank (scratch form). " +
      "'forge.gallery.filter' (optional templateIds/domains - filters visible tiles; pass curated ids from CATALOGUE.md, not raw query strings), " +
      "'forge.gallery.clear_filter' (resets the gallery to show all templates), " +
      "'forge.select_template' (requires templateId - flips gallery -> preview with that template loaded), " +
      "'forge.back_to_gallery' (returns from preview to the gallery; clears any preview overrides), " +
      "'forge.set_field' (requires field + value - in blank mode writes to the form draft; in preview mode stashes into a preview-overrides buffer that merges into the commit payload when the operator clicks Forge this. Use this for sandbox/channel/owner overrides like 'sandboxed telegram version'), " +
      "'forge.add_skill' / 'forge.remove_skill' (requires skill - adjusts the force-loaded skills list; blank mode only), " +
      "'forge.suggest' (requires field + value - shows a dimmed suggestion chip; blank mode only), " +
      "'forge.highlight' (requires section - pulses a card section to draw attention), " +
      "'forge.commit_request' (shows a small banner nudging the operator to press Forge this / signal commit intent; optional reason string). " +
      "'forge.start_building' is legacy and dispatches as a no-op -- use 'forge.set_field' for preview overrides instead. " +
      "Other: " +
      "'panel.close' (closes whatever right-panel tool is active). " +
      "'page.navigate' (requires path - a root-relative UI route like /settings/models) moves the operator's " +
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
            "path must be a root-relative UI route like /settings/models (no scheme or host). Get routes from the web-ui-pages skill.",
          );
        }
      }
      if (command === "forge.set_field" || command === "forge.suggest") {
        const field = params.field as string | undefined;
        if (!field) return err("missing_field", `${command} requires a field name.`);
        if (!FORGE_DRAFT_FIELDS.has(field)) {
          return err("unknown_field", `Unknown forge field: ${field}. Expected one of: ${[...FORGE_DRAFT_FIELDS].join(", ")}.`);
        }
        if (typeof params.value === "undefined") {
          return err("missing_value", `${command} requires a value.`);
        }
      }
      if (command === "forge.add_skill" || command === "forge.remove_skill") {
        const skill = params.skill as string | undefined;
        if (!skill) return err("missing_skill", `${command} requires a skill name.`);
      }
      if (command === "forge.highlight") {
        const section = params.section as string | undefined;
        if (!section) return err("missing_section", "forge.highlight requires a section.");
        if (!FORGE_HIGHLIGHT_SECTIONS.has(section)) {
          return err("unknown_section", `Unknown forge section: ${section}.`);
        }
      }
      if (command === "forge.select_template") {
        const templateId = params.templateId as string | undefined;
        if (!templateId) return err("missing_template_id", "forge.select_template requires a templateId.");
        // Validate the id against the template registry so hallucinated
        // ids (e.g. "website-builder" when no such pack exists) get caught
        // with a useful error instead of silently opening a blank preview.
        try {
          const { getTemplate } = await import("../template-registry.js");
          const tmpl = await getTemplate(templateId);
          if (!tmpl) {
            return err(
              "unknown_template",
              `Template '${templateId}' does not exist. Read ~/.openclaw/skills-main/forge/CATALOGUE.md for the full list of valid template ids, then retry with a real one.`,
            );
          }
        } catch {
          // Template registry unavailable -- let the command through and
          // let the UI handle the 404 gracefully.
        }
      }
      if (command === "forge.gallery.filter") {
        // Reject raw-string matches: the catalogue is the matching surface.
        // Main must read ~/.openclaw/skills-main/forge/CATALOGUE.md, pick ids,
        // and pass templateIds. query is a deprecated legacy param kept only
        // for a potential future human-typed search input.
        const hasQuery = typeof params.query === "string" && (params.query as string).trim().length > 0;
        const hasDomains = Array.isArray(params.domains) && (params.domains as unknown[]).length > 0;
        const hasTemplateIds = Array.isArray(params.templateIds) && (params.templateIds as unknown[]).length > 0;
        if (hasQuery && !hasTemplateIds && !hasDomains) {
          return err(
            "catalogue_required",
            "forge.gallery.filter rejects raw 'query' strings -- substring match over name/title misses skills and capabilities, so you almost never get useful results. Read ~/.openclaw/skills-main/forge/CATALOGUE.md, pick 3-6 best-fit template ids from it, and retry with { templateIds: [<ids>] }. If the operator named one specific template, use forge.select_template instead.",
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
            const { getTemplate } = await import("../template-registry.js");
            const ids = params.templateIds as string[];
            const invalid: string[] = [];
            for (const id of ids) {
              const tmpl = await getTemplate(id);
              if (!tmpl) invalid.push(id);
            }
            if (invalid.length > 0 && invalid.length === ids.length) {
              return err(
                "all_templates_unknown",
                `None of the template ids exist: ${invalid.join(", ")}. Read ~/.openclaw/skills-main/forge/CATALOGUE.md for valid ids.`,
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
        stepName: params.stepName,
        workspaceId: params.workspaceId,
        path: params.path,
        flowName: params.flowName,
        providerId: params.providerId,
        field: params.field,
        value: params.value,
        skill: params.skill,
        section: params.section,
        reason: params.reason,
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
      "Open an already-hosted URL in the operator's live preview pane (iframe, always wide mode). " +
      "Use this for running dev servers, deployed pages, framework apps, and any multi-file website or web app the operator should see. " +
      "The URL must already be accessible from the operator's browser -- this tool does not host files for you. " +
      "Use workspace_preview only for self-contained single-file previews. " +
      "If the target site sets X-Frame-Options or a restrictive Content-Security-Policy " +
      "frame-ancestors directive, browsers will block the embed — the tool detects this " +
      "and the operator sees an 'Open in new tab' fallback card instead of the page.",
    parameters: PreviewUrlInput,
    async execute(_id: string, params: Record<string, unknown>) {
      const url = params.url as string;
      if (!url) return err("missing_url", "url is required.");
      const check = await checkUrlEmbeddable(url);
      if (!check.embeddable) {
        return ok({
          action: "preview_url",
          url,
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
        embeddable: true,
        message: `Preview opened: ${url}`,
      });
    },
  };
}
