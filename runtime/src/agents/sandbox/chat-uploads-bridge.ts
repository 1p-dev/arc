import path from "node:path";
import { A2A_TRANSFER_INBOX_FOLDER } from "../../a2a/files/transfer-inbox-folder.js";
import { INBOUND_MEDIA_RELATIVE_DIR, WEB_CHAT_UPLOADS_DIR } from "../../sessions/inbound-media-dir.js";
import { chatUploadFolderName, isAnotherChatsUpload, isOutsideJailedChatAreas } from "./chat-uploads.js";
import type { SandboxFsBridge, SandboxListPrune, SandboxResolvedPath } from "./fs-bridge.js";
import { hidePathsFromFsBridge } from "./hidden-paths-bridge.js";

const INBOUND_SEGMENTS = INBOUND_MEDIA_RELATIVE_DIR.split("/");

/**
 * The fs bridge of a jailed run: only the run's own chat's uploads exist, and
 * nothing the operator attached in the web chat does. `hostRoots` are the
 * sandbox's workspace and agent workspace on the host; the bridge names their
 * container roots, which anchor the root-level rules on every mount.
 */
export function hideOtherChatsUploads(
  bridge: SandboxFsBridge,
  sessionKey: string,
  hostRoots: readonly string[],
): SandboxFsBridge {
  const ownFolder = chatUploadFolderName(sessionKey);
  const containerRoots = mountRoots(bridge, hostRoots);
  return hidePathsFromFsBridge(
    bridge,
    (resolved) =>
      [resolved.relativePath, resolved.containerPath, resolved.hostPath].some((candidate) =>
        isAnotherChatsUpload(candidate, ownFolder),
      ) || isOutsideJailedChatAreas(workspaceRelative(resolved, containerRoots), ownFolder),
    (listedBase) => pruneForJailedList(listedBase, containerRoots, ownFolder),
  );
}

/**
 * Directory-level pruning rules for a listing under `listedBase` so hidden
 * upload areas (`attachments/`, other chats under `media/inbound/` and `inbox/`)
 * are skipped before descending and never consume the listing's file cap.
 */
function pruneForJailedList(
  listedBase: SandboxResolvedPath,
  containerRoots: readonly string[],
  ownFolder: string | undefined,
): SandboxListPrune {
  const skipDirs: string[] = [];
  const keepOnlyChildIn: Array<{ dir: string; keepChild?: string }> = [];
  const keepOnlyChildAt: Array<{ segments: readonly string[]; keepChild?: string }> = [
    { segments: INBOUND_SEGMENTS, ...(ownFolder ? { keepChild: ownFolder } : {}) },
  ];

  const wsRel = workspaceRelative(listedBase, containerRoots);
  if (wsRel !== null) {
    const wsSegments = wsRel
      .replace(/\\/g, "/")
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".")
      .map((segment) => segment.toLowerCase());
    if (wsSegments.length === 0) {
      skipDirs.push(WEB_CHAT_UPLOADS_DIR);
      keepOnlyChildIn.push({
        dir: A2A_TRANSFER_INBOX_FOLDER,
        ...(ownFolder ? { keepChild: ownFolder } : {}),
      });
    } else if (wsSegments[0] === WEB_CHAT_UPLOADS_DIR) {
      skipDirs.push("");
    } else if (wsSegments[0] === A2A_TRANSFER_INBOX_FOLDER && wsSegments.length === 1) {
      keepOnlyChildIn.push({ dir: "", ...(ownFolder ? { keepChild: ownFolder } : {}) });
    }
  }

  for (const candidate of [listedBase.relativePath, listedBase.containerPath, listedBase.hostPath]) {
    if (typeof candidate !== "string") {
      continue;
    }
    const segments = candidate
      .replace(/\\/g, "/")
      .split("/")
      .filter((segment) => segment !== "" && segment !== ".")
      .map((segment) => segment.toLowerCase());
    if (
      segments.length >= INBOUND_SEGMENTS.length &&
      INBOUND_SEGMENTS.every(
        (segment, index) => segments[segments.length - INBOUND_SEGMENTS.length + index] === segment,
      )
    ) {
      keepOnlyChildIn.push({ dir: "", ...(ownFolder ? { keepChild: ownFolder } : {}) });
    } else if (INBOUND_SEGMENTS.length === 2 && segments.at(-1) === INBOUND_SEGMENTS[0]) {
      keepOnlyChildIn.push({
        dir: INBOUND_SEGMENTS[1],
        ...(ownFolder ? { keepChild: ownFolder } : {}),
      });
    }
  }

  return {
    ...(skipDirs.length > 0 ? { skipDirs } : {}),
    ...(keepOnlyChildIn.length > 0 ? { keepOnlyChildIn } : {}),
    keepOnlyChildAt,
  };
}

/** The container roots of the given host roots, longest first. A root the bridge will not map is left out. */
function mountRoots(bridge: SandboxFsBridge, hostRoots: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const hostRoot of hostRoots) {
    try {
      roots.add(bridge.resolvePath({ filePath: hostRoot }).containerPath.replace(/\/+$/, "") || "/");
    } catch {
      // Not a mount of this sandbox (an agent workspace a `none` jail does not mount).
    }
  }
  return [...roots].toSorted((a, b) => b.length - a.length);
}

/** The path relative to the mount root holding it, or null when no known root does. */
function workspaceRelative(resolved: SandboxResolvedPath, containerRoots: readonly string[]): string | null {
  const containerPath = resolved.containerPath.replace(/\\/g, "/");
  for (const root of containerRoots) {
    if (containerPath === root) {
      return "";
    }
    const prefix = root === "/" ? "/" : `${root}/`;
    if (containerPath.startsWith(prefix)) {
      return containerPath.slice(prefix.length);
    }
  }
  return path.posix.isAbsolute(resolved.relativePath) ? null : resolved.relativePath;
}
