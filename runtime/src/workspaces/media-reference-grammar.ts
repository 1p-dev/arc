/**
 * The `workspace://` link grammar, and nothing else.
 *
 * `workspace://<workspace id or slug>/<workspace-relative path>` is how a file
 * in a Workspace is named in text: a Workspace tool returns one, an agent puts
 * one in a reply, the media tools take one. This is the ONE parser of it. It is
 * pure string work, so it lives apart from `media-references.ts`, which reaches
 * the Workspace access layer and the managed temp root: a caller that only
 * needs to know what a text NAMES must not drag either behind it
 * (`a2a/files/workspace-links-crossing.ts` is such a caller, on a public route).
 *
 * Bodies verbatim from `media-references.ts`, which re-exports these so existing
 * callers see one module.
 */

import path from "node:path";

export type ParsedWorkspaceMediaReference = {
  workspaceIdOrSlug: string;
  relativePath: string;
  basePath?: string;
  fileName: string;
};

export type WorkspaceMediaErrorCode =
  | "workspace_media_reference_invalid"
  | "workspace_media_access_denied"
  | "workspace_media_stage_failed";

export class WorkspaceMediaError extends Error {
  constructor(
    readonly code: WorkspaceMediaErrorCode,
    readonly kind: "unsupported" | "policy" | "transient",
    message: string,
    readonly remedy: string,
    readonly retriable: boolean,
  ) {
    super(message);
    this.name = "WorkspaceMediaError";
  }
}

/** What every malformed link is answered with. Exported for the one caller that degrades an unknown fault to it. */
export function invalidWorkspaceMediaReference(): WorkspaceMediaError {
  return new WorkspaceMediaError(
    "workspace_media_reference_invalid",
    "unsupported",
    "Invalid workspace media reference.",
    "Use the workspace:// link returned by a Workspace tool.",
    false,
  );
}

export function parseWorkspaceMediaReference(value: string): ParsedWorkspaceMediaReference {
  const match = /^workspace:\/\/([^/?#]+)(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/i.exec(value.trim());
  if (!match) {
    throw invalidWorkspaceMediaReference();
  }

  let workspaceIdOrSlug: string;
  let relativePath: string;
  try {
    workspaceIdOrSlug = decodeURIComponent(match[1]).trim();
    relativePath = decodeURIComponent((match[2] ?? "").replace(/^\/+/, ""));
  } catch {
    throw invalidWorkspaceMediaReference();
  }

  if (
    !workspaceIdOrSlug ||
    workspaceIdOrSlug.includes("/") ||
    workspaceIdOrSlug.includes("\\") ||
    workspaceIdOrSlug.includes("\0") ||
    !relativePath ||
    relativePath.includes("\\") ||
    relativePath.includes("\0")
  ) {
    throw invalidWorkspaceMediaReference();
  }

  const segments = relativePath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw invalidWorkspaceMediaReference();
  }

  const normalised = path.posix.normalize(relativePath);
  if (normalised === "." || normalised === ".." || normalised.startsWith("../") || path.posix.isAbsolute(normalised)) {
    throw invalidWorkspaceMediaReference();
  }

  const basePathValue = path.posix.dirname(normalised);
  return {
    workspaceIdOrSlug,
    relativePath: normalised,
    ...(basePathValue === "." ? {} : { basePath: basePathValue }),
    fileName: path.posix.basename(normalised),
  };
}
