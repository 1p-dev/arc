import type { MemorySpaceSnapshot } from "../memory-spaces/provider.js";
import type { EngramTargetBinding } from "./types.js";

function normaliseRelativePath(value: string, errorCode: string): string {
  const path = value
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  if (
    !path ||
    /^[A-Za-z]:\//.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error(errorCode);
  }
  return path;
}

function normaliseIndexedRoot(value: string): string {
  const root = value.trim().replaceAll("\\", "/").replace(/\/+$/g, "") || ".";
  if (root === ".") return root;
  return normaliseRelativePath(root, "engram_indexed_root_invalid");
}

export function targetBindingFromMemorySpaceSnapshot(
  snapshot: MemorySpaceSnapshot,
): EngramTargetBinding {
  if (snapshot.identity.id !== snapshot.id) {
    throw new Error("memory_space_snapshot_identity_mismatch");
  }
  return {
    memoryId: snapshot.identity.id,
    bindingVersion: snapshot.identity.bindingVersion,
    rootFingerprint: snapshot.identity.rootFingerprint,
    workspaceId: snapshot.workspace.id,
    basePath: snapshot.workspace.basePath,
    foldSourceId: snapshot.fold.sourceId,
    foldProjectSlug: snapshot.fold.projectSlug,
    foldProjectId: snapshot.fold.projectId,
    foldEndpointUrl: snapshot.fold.endpointUrl,
    layout: snapshot.layout,
    indexedRoot: normaliseIndexedRoot(snapshot.indexedRoot),
    excludedRoots: snapshot.nestedRoots.map((root) =>
      normaliseRelativePath(root, "engram_nested_root_invalid"),
    ),
    zoneRootsExplicit: snapshot.zoneRootsExplicit !== false,
    zones: snapshot.zones.map((zone) => ({
      path: normaliseRelativePath(zone.path, "engram_zone_path_invalid"),
      policy: zone.mount ? "untouched" : zone.policy,
    })),
  };
}

export function sameEngramTargetBinding(
  left: EngramTargetBinding | null | undefined,
  right: EngramTargetBinding | null | undefined,
): boolean {
  return (
    !!left &&
    !!right &&
    left.memoryId === right.memoryId &&
    left.bindingVersion === right.bindingVersion &&
    left.rootFingerprint === right.rootFingerprint &&
    left.workspaceId === right.workspaceId &&
    left.basePath === right.basePath &&
    left.foldSourceId === right.foldSourceId &&
    left.foldProjectSlug === right.foldProjectSlug &&
    left.foldProjectId === right.foldProjectId &&
    left.foldEndpointUrl === right.foldEndpointUrl &&
    left.layout === right.layout &&
    left.indexedRoot === right.indexedRoot &&
    JSON.stringify(left.excludedRoots) === JSON.stringify(right.excludedRoots) &&
    (left.zoneRootsExplicit !== false) === (right.zoneRootsExplicit !== false) &&
    JSON.stringify(left.zones) === JSON.stringify(right.zones)
  );
}

export function assertEngramTargetBinding(
  snapshot: MemorySpaceSnapshot,
  expected: EngramTargetBinding,
): void {
  if (!sameEngramTargetBinding(targetBindingFromMemorySpaceSnapshot(snapshot), expected)) {
    throw new Error("engram_sleep_target_binding_changed");
  }
}
