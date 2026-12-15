/**
 * Whether a local file may become a document of a share (D4 as amended,
 * lanes/core.md "A document is a plain file inside the workspace").
 *
 * A document is a plain regular file inside its workspace, reachable by the
 * share chat's agent, not a protected instruction file, a secret-bearing name,
 * a gateway store, a file a member sent in (`shared/<tag>/incoming/`) or the
 * transfer inbox, not a link out (symbolic or hard), and at most 64 MiB. Its
 * key in the share is its basename, NFC, under the one filename rule.
 *
 * The file is checked by opening it the way a send will read it
 * (`openFileWithinRoot`, no symlink at any step, no hard link, physical
 * containment) and asking the agent file policy about the file actually
 * opened, so what passes here is what a send can read.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { isAgentWriteOnlyWorkspaceFile } from "../canon/agent-write-only-workspace-files.js";
import {
  AgentProtectedPathError,
  dropKeptAgentProtectedPathPolicy,
  keptAgentProtectedPathPolicy,
} from "../infra/agent-protected-path.js";
import { SafeOpenError, openFileWithinRoot } from "../infra/fs-safe.js";
import type { PanelTab, PanelsState } from "../panels/types.js";
import { requireWorkspaceFileAccess, type WorkspaceCallerContext } from "../workspaces/access.js";
import { getWorkspaceProtection, protectedEntryFor, type WorkspaceProtection } from "../workspaces/files.js";
import { namesSecretBearingFile } from "../workspaces/protected-names.js";
import { isCrossedContentPath, readShareFilename } from "./paths.js";
import { SHARE_DOCUMENT_MAX_BYTES, type ShareRefusal, type ShareRpcRefusal } from "./types.js";

/** The basename of a workspace path under the filename rule, normalised to NFC first. */
export function shareFilenameForPath(
  relativePath: string,
): { ok: true; filename: string; nameKey: string } | { ok: false; code: ShareRpcRefusal } {
  const base = relativePath.split("/").pop() ?? "";
  const reading = readShareFilename(base.normalize("NFC"));
  if (reading.ok) {
    return reading;
  }
  if (reading.reason === "secret_name") {
    return { ok: false, code: "secret_path" };
  }
  if (reading.reason === "protected_name") {
    return { ok: false, code: "protected_path" };
  }
  return { ok: false, code: "unsafe_path" };
}

export type AdmittedShareDocument = {
  workspaceId: string;
  /** The workspace-relative path, as given (already plain). */
  path: string;
  filename: string;
  nameKey: string;
  size: number;
};

export type DocumentAdmissionDeps = {
  /** The workspace's canonical id, root and protection lists, checked for the caller's `use`; throws when it may not. */
  resolveWorkspace: (
    workspaceId: string,
    relativePath: string,
    caller: WorkspaceCallerContext,
  ) => Promise<{ id?: string; localPath: string; protection: WorkspaceProtection }>;
  /** Throws `AgentProtectedPathError` for a gateway store, by the opened file's real path. */
  assertReadable: (realPath: string) => Promise<void>;
};

const DEFAULT_DEPS: DocumentAdmissionDeps = {
  resolveWorkspace: async (workspaceId, relativePath, caller) => {
    const access = await requireWorkspaceFileAccess(workspaceId, undefined, relativePath, caller, "use");
    return {
      id: access.workspace.id,
      localPath: access.workspace.localPath,
      protection: getWorkspaceProtection(access.workspace),
    };
  },
  assertReadable: async (realPath) => {
    try {
      await keptAgentProtectedPathPolicy().assertPath({ path: realPath, operation: "read" });
    } catch (error) {
      if (!(error instanceof AgentProtectedPathError)) {
        dropKeptAgentProtectedPathPolicy();
      }
      throw error;
    }
  },
};

function refuse(code: ShareRpcRefusal, message: string): ShareRefusal {
  return { ok: false, code, message };
}

const ENCODED_SEPARATOR_OR_DOT = /%(?:2e|2f|5c|25)/i;

/** A workspace-relative path in plain form only: no absolute, backslash, NUL, dot segment or encoded escape. */
function plainRelativePath(raw: string): string | null {
  if (
    raw.length === 0 ||
    raw.includes("\\") ||
    raw.includes("\0") ||
    raw.startsWith("/") ||
    path.isAbsolute(raw) ||
    ENCODED_SEPARATOR_OR_DOT.test(raw)
  ) {
    return null;
  }
  const segments = raw.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return raw;
}

/**
 * The rules above read the path as written. A folder link that stays inside
 * the workspace (`docs/in` to `shared/<tag>/incoming/...`, `docs/e` to
 * `engram`) passes them and the safe open, so each is asked again of the file
 * actually opened, measured from the workspace's real root as hosting measures
 * it (sharing security code review FB-A3). The lexical checks stay as the
 * early answer.
 */
async function refuseByRealPath(
  workspace: { localPath: string; protection: WorkspaceProtection },
  realPath: string,
): Promise<ShareRefusal | null> {
  let real: string;
  try {
    real = path
      .relative(await fs.realpath(workspace.localPath), realPath)
      .split(path.sep)
      .join("/");
  } catch {
    return refuse("outside_workspace", "That file is not a plain file inside its workspace.");
  }
  if (real === "" || real === ".." || real.startsWith("../") || path.isAbsolute(real)) {
    return refuse("outside_workspace", "That file is not a plain file inside its workspace.");
  }
  if (isCrossedContentPath(real)) {
    return refuse("unsafe_path", "A file another instance sent cannot be shared on.");
  }
  if (namesSecretBearingFile(real)) {
    return refuse("secret_path", "That file can hold secrets and is never shared.");
  }
  if (isAgentWriteOnlyWorkspaceFile(real) || protectedEntryFor(workspace.protection, real) !== null) {
    return refuse("protected_path", "That file is protected and is never shared.");
  }
  return null;
}

/**
 * Check one local file for a share. The caller is the share chat's agent (its
 * `agentId` and `sessionKey`); the access layer decides whether that agent may
 * read the workspace, so another agent's workspace answers `no_access`.
 */
export async function admitShareDocument(
  params: { workspaceId: string; path: string; caller: WorkspaceCallerContext },
  deps: DocumentAdmissionDeps = DEFAULT_DEPS,
): Promise<{ ok: true; document: AdmittedShareDocument } | ShareRefusal> {
  const relative = plainRelativePath(params.path);
  if (!relative) {
    return refuse("unsafe_path", "A document is named by a plain path inside its workspace.");
  }
  if (isCrossedContentPath(relative)) {
    return refuse("unsafe_path", "A file another instance sent cannot be shared on.");
  }
  // Secret names first, so `.env` reads as a secret and not as a dotfile.
  if (namesSecretBearingFile(relative)) {
    return refuse("secret_path", "That file can hold secrets and is never shared.");
  }
  const name = shareFilenameForPath(relative);
  if (!name.ok) {
    return refuse(name.code, "That file cannot be shared.");
  }
  if (isAgentWriteOnlyWorkspaceFile(relative)) {
    return refuse("protected_path", "That file is never shared.");
  }
  let workspace: { id?: string; localPath: string; protection: WorkspaceProtection };
  try {
    workspace = await deps.resolveWorkspace(params.workspaceId, relative, params.caller);
  } catch {
    return refuse("no_access", "This chat's agent cannot read that file.");
  }
  if (protectedEntryFor(workspace.protection, relative) !== null) {
    return refuse("protected_path", "That file is protected and is never shared.");
  }
  const absolute = path.join(workspace.localPath, relative);
  let leaf: import("node:fs").Stats;
  try {
    leaf = await fs.lstat(absolute);
  } catch {
    return refuse("not_a_file", "That file is not there.");
  }
  if (leaf.isSymbolicLink()) {
    return refuse("outside_workspace", "A link is never shared; share the file itself.");
  }
  if (!leaf.isFile()) {
    return refuse("not_a_file", "Only a file can be shared.");
  }
  if (leaf.nlink > 1) {
    return refuse("hard_link", "A file with more than one name is never shared.");
  }
  let opened: Awaited<ReturnType<typeof openFileWithinRoot>>;
  try {
    opened = await openFileWithinRoot({ rootDir: workspace.localPath, relativePath: relative });
  } catch (error) {
    if (error instanceof SafeOpenError) {
      return refuse(
        error.code === "not-found" ? "not_a_file" : "outside_workspace",
        "That file is not a plain file inside its workspace.",
      );
    }
    throw error;
  }
  try {
    try {
      await deps.assertReadable(opened.realPath);
    } catch (error) {
      if (error instanceof AgentProtectedPathError) {
        return refuse("protected_path", "That file is one of the gateway's own stores.");
      }
      throw error;
    }
    const byRealPath = await refuseByRealPath(workspace, opened.realPath);
    if (byRealPath) {
      return byRealPath;
    }
    if (opened.stat.size > SHARE_DOCUMENT_MAX_BYTES) {
      return refuse("too_large", "A shared document is at most 64 MiB.");
    }
    return {
      ok: true,
      document: {
        workspaceId: workspace.id ?? params.workspaceId,
        path: relative,
        filename: name.filename,
        nameKey: name.nameKey,
        size: opened.stat.size,
      },
    };
  } finally {
    await opened.handle.close().catch(() => {});
  }
}

/**
 * The one file a chat tab offers to a share, or null: a `file` tab's own
 * `source.path` (never the sibling it was stepped to, whose tab still names its
 * own file), and a Files tab's open file (its view's `selected`, what the
 * person has open in it; operator, 2026-10-27: a file opened from Files is
 * shared like a file tab). The share records the path when it is turned on, so
 * browsing on in the Files tab afterwards changes nothing shared. The browser's
 * copy of this rule is `shareableTabFile` in ui/src/components/sharing/file-tab-match.ts.
 */
export function shareableTabFile(tab: PanelTab): { workspaceId: string; path: string } | null {
  if (tab.kind === "file") {
    return { workspaceId: tab.source.workspaceId, path: tab.source.path };
  }
  if (tab.kind === "folder") {
    const selected = tab.view?.selected;
    return typeof selected === "string" && selected ? { workspaceId: tab.source.workspaceId, path: selected } : null;
  }
  return null;
}

/** The file a chat tab names, for a share (`shareableTabFile`), or why it names none. */
export function fileTabSource(
  state: PanelsState,
  tabId: string,
): { ok: true; workspaceId: string; path: string } | ShareRefusal {
  const tab = state.tabs.find((candidate) => candidate.id === tabId);
  if (!tab) {
    return refuse("tab_not_found", "That tab is not open in this chat.");
  }
  const file = shareableTabFile(tab);
  if (!file) {
    return tab.kind === "folder"
      ? refuse("not_a_file", "That Files tab has no file open; open the file in it first.")
      : refuse("not_a_file", "Only a file tab, or a file open in a Files tab, can be shared.");
  }
  return { ok: true, ...file };
}

/**
 * Admit several documents at once, refusing the set when two share a folded
 * name (D4: one name per document in a share), or when a name is already held.
 */
export async function admitShareDocuments(
  candidates: ReadonlyArray<{ workspaceId: string; path: string }>,
  caller: WorkspaceCallerContext,
  heldNameKeys: ReadonlySet<string> = new Set(),
  deps: DocumentAdmissionDeps = DEFAULT_DEPS,
): Promise<{ ok: true; documents: AdmittedShareDocument[] } | ShareRefusal> {
  const admitted: AdmittedShareDocument[] = [];
  const names = new Set(heldNameKeys);
  for (const candidate of candidates) {
    const result = await admitShareDocument({ ...candidate, caller }, deps);
    if (!result.ok) {
      return result;
    }
    if (names.has(result.document.nameKey)) {
      return refuse("name_taken", "Two documents in a share cannot have the same name.");
    }
    names.add(result.document.nameKey);
    admitted.push(result.document);
  }
  return { ok: true, documents: admitted };
}
