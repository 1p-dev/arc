/**
 * `workspace://` media references for the image and pdf tools: the parser, the
 * staging of a Workspace file into the managed temp root for the analyser, and
 * the before/after tool-call hooks that rewrite the reference and clean the
 * staged copy. Moved verbatim from the plugin by plugin-migration chunk 23; the
 * plugin's boot still installs the hooks through the `player-one-workspaces` seam
 * until the runtime registers its own hooks (chunk 22's mechanism).
 */
import { closeSync, constants } from "node:fs";
import { copyFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { resolveManagedPlayerOneTmpDir } from "../infra/managed-temp.js";
import { buildRandomTempFilePath } from "../plugin-sdk/temp-path.js";
import { requireWorkspaceFileAccess, type WorkspaceCallerContext } from "./access.js";
import { resolveWorkspaceFileForTransfer } from "./files.js";
import { type ContainedFile, openContainedFileSync } from "./pinned-fs.js";
import {
  invalidWorkspaceMediaReference,
  parseWorkspaceMediaReference,
  WorkspaceMediaError,
  type ParsedWorkspaceMediaReference,
} from "./media-reference-grammar.js";

// The link grammar is pure and has its own module; existing callers still see it here.
export { parseWorkspaceMediaReference, type ParsedWorkspaceMediaReference } from "./media-reference-grammar.js";

type MediaToolFields = {
  single: "image" | "pdf";
  multiple: "images" | "pdfs";
};

const MEDIA_TOOL_FIELDS: Readonly<Record<string, MediaToolFields>> = {
  image: { single: "image", multiple: "images" },
  oc_image: { single: "image", multiple: "images" },
  pdf: { single: "pdf", multiple: "pdfs" },
  oc_pdf: { single: "pdf", multiple: "pdfs" },
};

/**
 * Name the scratch root the runtime actually resolved, never a literal.
 *
 * This remedy used to hardcode "/tmp/player-one/managed/<job>", which is wrong on any
 * instance whose temp or state roots sit elsewhere -- k8s and bare metal do not
 * agree on either -- and invited a literal "<job>" segment. Resolution can fail
 * against an older runtime, so the advice is dropped rather than guessed (#423).
 */
function stagingFallbackAdvice(): string {
  try {
    return ` If it still fails, copy the media under ${resolveManagedPlayerOneTmpDir()} and pass that path.`;
  } catch {
    return "";
  }
}

const WORKSPACE_REFERENCE_PREFIX = /^workspace:\/\//i;

/**
 * Staging a workspace file for a media tool is a file copy, so it is carried as
 * a path rather than a Buffer.
 *
 * This previously read the whole file synchronously, base64-encoded it, decoded
 * it back to a Buffer and wrote that out -- roughly 3.3x the file size in
 * off-heap memory, on the main thread, to produce a copy of a file that was
 * already on disk. On the media jobs this path serves (video and image assets)
 * that was hundreds of megabytes per reference and multi-second event-loop
 * blocks. Nothing downstream ever wanted the bytes in this process.
 */
export type WorkspaceMediaFile = {
  fileName: string;
  sourcePath: string;
  /** The workspace root the file was resolved in; when present, staging re-checks the file against it. */
  root?: string;
};

export type WorkspaceMediaReferenceDeps = {
  read: (reference: ParsedWorkspaceMediaReference, context: WorkspaceCallerContext) => Promise<WorkspaceMediaFile>;
  stage: (file: WorkspaceMediaFile) => Promise<string>;
  remove: (stagedPath: string) => Promise<void>;
};

const defaultDeps: WorkspaceMediaReferenceDeps = {
  async read(reference, context) {
    const access = await requireWorkspaceFileAccess(
      reference.workspaceIdOrSlug,
      reference.basePath,
      reference.fileName,
      context,
      "use",
    );
    const resolved = await resolveWorkspaceFileForTransfer(
      { provider: "local", uri: access.workspace.localPath },
      reference.relativePath,
    );
    return { fileName: resolved.fileName, sourcePath: resolved.absolutePath, root: resolved.root };
  },
  async stage(file) {
    const stagedPath = buildRandomTempFilePath({
      prefix: "player-one-workspace-media",
      extension: path.extname(file.fileName),
    });
    let held: ContainedFile | undefined;
    try {
      // The check that produced `sourcePath` ran earlier. The file is opened
      // again here and proven to be inside the root and shared with no other
      // name, and on Linux the copy reads that open descriptor, so a swap in
      // between cannot read anything else.
      held = file.root
        ? openContainedFileSync(await realpath(file.root), file.sourcePath, { noFollow: true, rejectHardlinks: true })
        : undefined;
      const source = held && process.platform === "linux" ? `/proc/self/fd/${held.fd}` : file.sourcePath;
      // COPYFILE_EXCL preserves the previous `flag: "wx"` contract; the copy
      // itself is kernel-side, so a 500 MB asset costs this process nothing.
      await copyFile(source, stagedPath, constants.COPYFILE_EXCL);
      return stagedPath;
    } catch (error) {
      await rm(stagedPath, { force: true }).catch(() => {});
      throw error;
    } finally {
      if (held) {
        closeSync(held.fd);
      }
    }
  },
  async remove(stagedPath) {
    await rm(stagedPath, { force: true });
  },
};

function toBlockReason(error: WorkspaceMediaError): string {
  return JSON.stringify({
    status: "error",
    code: error.code,
    error: error.message,
    errorContext: {
      kind: error.kind,
      remedy: error.remedy,
      retriable: error.retriable,
    },
  });
}

function workspaceValues(params: Record<string, unknown>, fields: MediaToolFields): string[] {
  const values: string[] = [];
  const single = params[fields.single];
  if (typeof single === "string") {
    values.push(single);
  }
  const multiple = params[fields.multiple];
  if (Array.isArray(multiple)) {
    values.push(...multiple.filter((value): value is string => typeof value === "string"));
  }
  return values;
}

export async function rewriteMediaWorkspaceReferences(
  toolName: string,
  params: Record<string, unknown>,
  context: WorkspaceCallerContext,
  deps: WorkspaceMediaReferenceDeps = defaultDeps,
): Promise<
  | { outcome: "pass" }
  | { outcome: "ready"; params: Record<string, unknown>; stagedPaths: string[] }
  | { outcome: "blocked"; blockReason: string }
> {
  const fields = MEDIA_TOOL_FIELDS[toolName];
  if (!fields) {
    return { outcome: "pass" };
  }
  const references = workspaceValues(params, fields).filter((value) => WORKSPACE_REFERENCE_PREFIX.test(value.trim()));
  if (references.length === 0) {
    return { outcome: "pass" };
  }

  const stagedByReference = new Map<string, string>();
  try {
    for (const value of references) {
      if (stagedByReference.has(value)) {
        continue;
      }
      const reference = parseWorkspaceMediaReference(value);
      let file: WorkspaceMediaFile;
      try {
        file = await deps.read(reference, context);
      } catch {
        throw new WorkspaceMediaError(
          "workspace_media_access_denied",
          "policy",
          "Workspace media could not be authorised for this chat.",
          "Use a workspace:// link returned by a Workspace tool that this chat can access.",
          false,
        );
      }
      try {
        stagedByReference.set(value, await deps.stage(file));
      } catch {
        throw new WorkspaceMediaError(
          "workspace_media_stage_failed",
          "transient",
          "Workspace media could not be staged for analysis.",
          `Retry the analysis.${stagingFallbackAdvice()}`,
          true,
        );
      }
    }

    const rewritten = { ...params };
    const single = rewritten[fields.single];
    if (typeof single === "string" && stagedByReference.has(single)) {
      rewritten[fields.single] = stagedByReference.get(single);
    }
    const multiple = rewritten[fields.multiple];
    if (Array.isArray(multiple)) {
      rewritten[fields.multiple] = multiple.map((value) =>
        typeof value === "string" && stagedByReference.has(value) ? stagedByReference.get(value) : value,
      );
    }
    return {
      outcome: "ready",
      params: rewritten,
      stagedPaths: [...new Set(stagedByReference.values())],
    };
  } catch (error) {
    await Promise.allSettled([...stagedByReference.values()].map((value) => deps.remove(value)));
    const mediaError = error instanceof WorkspaceMediaError ? error : invalidWorkspaceMediaReference();
    return { outcome: "blocked", blockReason: toBlockReason(mediaError) };
  }
}

export function registerMediaWorkspaceReferenceHooks(
  api: {
    on: (event: string, handler: (event: any, context: any) => any) => void;
    logger?: { warn?: (message: string) => void };
  },
  deps: WorkspaceMediaReferenceDeps = defaultDeps,
): void {
  const stagedPaths = new Set<string>();

  api.on("before_tool_call", async (event: any, context: any) => {
    const toolName = context?.toolName ?? event?.toolName ?? "";
    const params = event?.params;
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return;
    }
    const result = await rewriteMediaWorkspaceReferences(toolName, params, context ?? {}, deps);
    if (result.outcome === "pass") {
      return;
    }
    if (result.outcome === "blocked") {
      return { block: true, blockReason: result.blockReason };
    }
    for (const stagedPath of result.stagedPaths) {
      stagedPaths.add(stagedPath);
    }
    return { params: result.params };
  });

  api.on("after_tool_call", async (event: any) => {
    const fields = MEDIA_TOOL_FIELDS[event?.toolName ?? ""];
    if (!fields || !event?.params || typeof event.params !== "object") {
      return;
    }
    const cleanup = workspaceValues(event.params, fields).filter((value) => stagedPaths.delete(value));
    await Promise.all(
      cleanup.map(async (stagedPath) => {
        try {
          await deps.remove(stagedPath);
        } catch (error) {
          api.logger?.warn?.(`[media-workspace] temp cleanup failed: ${String(error)}`);
        }
      }),
    );
  });
}
