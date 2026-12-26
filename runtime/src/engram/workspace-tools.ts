import type { AnyAgentTool } from "../agents/tools/common.js";
import { FILE_NOT_UTF8, isFileNotUtf8Error } from "../infra/utf8-text-edit.js";
import type { MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import {
  requireActiveNativeEngramTarget,
  type EngramToolCaller,
  type NativeEngramTargetDependencies,
} from "./active-target.js";
import { engramToolResult } from "./control-tools.js";
import { recordEngramSleepFoldMutation } from "./fold-notify.js";
import {
  assertEngramManifestWriteIsMonotonic,
  assertEngramMutationAllowed,
  type EngramMutationRequest,
} from "./mutation-policy.js";

type ToolParams = Record<string, unknown>;

function requiredString(params: ToolParams, key: string, allowEmpty = false): string {
  const value = params[key];
  if (typeof value !== "string" || (!allowEmpty && !value.trim())) {
    throw new Error(`${key}_required`);
  }
  return value;
}

function failure(cause: unknown) {
  return engramToolResult({
    error: isFileNotUtf8Error(cause) ? FILE_NOT_UTF8 : "engram_target_unavailable",
    message: cause instanceof Error ? cause.message : String(cause),
  });
}

const pathProperty = {
  type: "string",
  description: "Path relative to the active Memory Space root.",
};

async function withActiveTarget<T>(
  caller: EngramToolCaller,
  dependencies: NativeEngramTargetDependencies | undefined,
  action: (active: Awaited<ReturnType<typeof requireActiveNativeEngramTarget>>) => Promise<T>,
): Promise<T> {
  const active = await requireActiveNativeEngramTarget(caller, dependencies);
  try {
    return await action(active);
  } finally {
    await active.release();
  }
}

function mutationBeforeCommit(params: {
  active: Awaited<ReturnType<typeof requireActiveNativeEngramTarget>>;
  request: EngramMutationRequest;
  path: unknown;
  content?: unknown;
}): () => Promise<void> {
  return async () => {
    const snapshot = await params.active.assertActive();
    assertEngramMutationAllowed(params.active.target, params.request);
    if (params.request.kind === "write") {
      assertEngramManifestWriteIsMonotonic(
        params.active.target,
        snapshot.workspace.canonicalRoot,
        params.path,
        params.content,
      );
    }
  };
}

async function verifyReadStillActive(params: { assertActive: () => Promise<MemorySpaceSnapshot> }): Promise<void> {
  await params.assertActive();
}

export function createEngramWorkspaceListFilesTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_list_files",
    label: "List Memory Space Files",
    description:
      "Rarely list the immediate entries of one exact directory whose path is already known. This is non-recursive; never use repeated calls to discover taxonomy or enumerate a tree.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: {
          ...pathProperty,
          description:
            "One exact, already-known directory relative to the active Memory Space root. Omit only to list the root once.",
        },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          await active.assertActive();
          const value = await active.provider.files.list({
            selector: { id: active.snapshot.id },
            ...(typeof params.path === "string" && params.path.trim() ? { path: params.path } : {}),
          });
          await verifyReadStillActive(active);
          return value;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceInspectTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_inspect",
    label: "Inspect Memory Space Tree",
    description:
      "Inspect the active Memory Space in one bounded recursive pass and return summary counts plus removable empty directories. Use this mainly for cleanup. Do not run it as the ordinary note-filing prelude or replace it with repeated workspace_list_files calls.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: {
          ...pathProperty,
          description: "Optional directory relative to the active Memory Space root.",
        },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          await active.assertActive();
          const inspect = active.provider.files.inspect;
          if (!inspect) {
            throw new Error("memory_space_workspace_inspect_unavailable");
          }
          const value = await inspect({
            selector: { id: active.snapshot.id },
            ...(typeof params.path === "string" && params.path.trim() ? { path: params.path } : {}),
          });
          await verifyReadStillActive(active);
          const removableEmptyDirectories = value.removableEmptyDirectories.filter((path) => {
            try {
              assertEngramMutationAllowed(active.target, { kind: "delete-directory", path });
              return true;
            } catch {
              return false;
            }
          });
          const { removableEmptyDirectories: emptyDirectoriesObserved, ...counts } = value.counts;
          return {
            path: value.path,
            counts,
            emptyDirectoriesObserved,
            removableEmptyDirectories,
            reportedCandidatesExcludedByPolicy:
              value.removableEmptyDirectories.length - removableEmptyDirectories.length,
            truncated: value.truncated,
            emptyDirectoriesTruncated: value.emptyDirectoriesTruncated,
            limits: value.limits,
          };
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceSearchTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_search",
    label: "Search Memory Space Files",
    description:
      "Recursively find an exact string or filename inside the active Memory Space. Use only when that exact text or name is known; this is not taxonomy discovery.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "Exact text or filename to find." },
        path: { ...pathProperty, description: "Optional subdirectory to search." },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const query = requiredString(params, "query");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          await active.assertActive();
          const value = await active.provider.files.search({
            selector: { id: active.snapshot.id },
            query,
            ...(typeof params.path === "string" && params.path.trim() ? { path: params.path } : {}),
          });
          await verifyReadStillActive(active);
          return value;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceReadFileTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_read_file",
    label: "Read Memory Space File",
    description: "Read one file inside the active Memory Space.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: pathProperty },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          await active.assertActive();
          const value = await active.provider.files.read({
            selector: { id: active.snapshot.id },
            path,
          });
          await verifyReadStillActive(active);
          return value;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceWriteFileTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_write_file",
    label: "Write Memory Space File",
    description: "Create or completely rewrite a text file inside the active Memory Space.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: pathProperty,
        content: { type: "string", description: "Complete UTF-8 text content." },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const content = requiredString(params, "content", true);
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "write", path } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          const written = await active.provider.files.write({
            selector: { id: active.snapshot.id },
            path,
            content,
            overwrite: true,
            beforeCommit: mutationBeforeCommit({ active, request, path, content }),
          });
          recordEngramSleepFoldMutation({
            slug: active.snapshot.slug,
            systemRoot: active.snapshot.workspace.canonicalRoot,
            indexedRoot: active.snapshot.indexedRoot,
            changed: [path],
            notifyFn: dependencies?.notifyFold,
          });
          return written;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceEditFileTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_edit_file",
    label: "Edit Memory Space File",
    description: "Edit an existing text file in the active Memory Space by exact replacement.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "old_string", "new_string"],
      properties: {
        path: pathProperty,
        old_string: { type: "string", description: "Exact existing substring." },
        new_string: { type: "string", description: "Replacement substring." },
        replace_all: { type: "boolean", description: "Replace every occurrence." },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const oldString = requiredString(params, "old_string", true);
        const newString = requiredString(params, "new_string", true);
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "edit", path } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          const edited = await active.provider.files.edit({
            selector: { id: active.snapshot.id },
            path,
            oldString,
            newString,
            ...(typeof params.replace_all === "boolean" ? { replaceAll: params.replace_all } : {}),
            beforeCommit: mutationBeforeCommit({ active, request, path }),
          });
          recordEngramSleepFoldMutation({
            slug: active.snapshot.slug,
            systemRoot: active.snapshot.workspace.canonicalRoot,
            indexedRoot: active.snapshot.indexedRoot,
            changed: [path],
            notifyFn: dependencies?.notifyFold,
          });
          return edited;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceMoveFileTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_move_file",
    label: "Move Memory Space File",
    description: "Move or rename one file inside the active Memory Space without overwriting.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path", "destinationPath"],
      properties: {
        path: pathProperty,
        destinationPath: { ...pathProperty, description: "New target-relative file path." },
      },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const destinationPath = requiredString(params, "destinationPath");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "move", path, destinationPath } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          const moved = await active.provider.files.move({
            selector: { id: active.snapshot.id },
            path,
            destinationPath,
            beforeCommit: mutationBeforeCommit({ active, request, path }),
          });
          recordEngramSleepFoldMutation({
            slug: active.snapshot.slug,
            systemRoot: active.snapshot.workspace.canonicalRoot,
            indexedRoot: active.snapshot.indexedRoot,
            removed: [path],
            changed: [destinationPath],
            notifyFn: dependencies?.notifyFold,
          });
          return moved;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceDeleteFileTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_delete_file",
    label: "Delete Memory Space File",
    description: "Delete one regular file from the active Memory Space after preserving its useful content.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: pathProperty },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "delete", path } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          const deleted = await active.provider.files.delete({
            selector: { id: active.snapshot.id },
            path,
            beforeCommit: mutationBeforeCommit({ active, request, path }),
          });
          recordEngramSleepFoldMutation({
            slug: active.snapshot.slug,
            systemRoot: active.snapshot.workspace.canonicalRoot,
            indexedRoot: active.snapshot.indexedRoot,
            removed: [path],
            notifyFn: dependencies?.notifyFold,
          });
          return deleted;
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceCreateDirectoryTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_create_directory",
    label: "Create Memory Space Directory",
    description: "Create one exact directory inside a mutable Memory Space zone. Its parent must already exist.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: pathProperty },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "create-directory", path } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          return await active.provider.files.createDirectory({
            selector: { id: active.snapshot.id },
            path,
            beforeCommit: mutationBeforeCommit({ active, request, path }),
          });
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}

export function createEngramWorkspaceDeleteDirectoryTool(
  caller: EngramToolCaller,
  dependencies?: NativeEngramTargetDependencies,
): AnyAgentTool {
  return {
    name: "workspace_delete_directory",
    label: "Delete Empty Memory Space Directory",
    description: "Delete one exact empty, unprotected directory inside a mutable Memory Space zone.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: { path: pathProperty },
    },
    async execute(_id: string, rawParams: unknown, signal?: AbortSignal) {
      const params = rawParams as ToolParams;
      try {
        signal?.throwIfAborted();
        const path = requiredString(params, "path");
        const result = await withActiveTarget(caller, dependencies, async (active) => {
          const request = { kind: "delete-directory", path } as const;
          assertEngramMutationAllowed(active.target, request);
          await active.assertActive();
          return await active.provider.files.deleteDirectory({
            selector: { id: active.snapshot.id },
            path,
            beforeCommit: mutationBeforeCommit({ active, request, path }),
          });
        });
        return engramToolResult({ result });
      } catch (cause) {
        return failure(cause);
      }
    },
  };
}
