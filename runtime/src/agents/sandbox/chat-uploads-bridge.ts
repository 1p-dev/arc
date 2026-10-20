import path from "node:path";
import { chatUploadFolderName, isAnotherChatsUpload, isOutsideJailedChatAreas } from "./chat-uploads.js";
import type { SandboxFsBridge, SandboxResolvedPath } from "./fs-bridge.js";
import { hidePathsFromFsBridge } from "./hidden-paths-bridge.js";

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
  );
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
