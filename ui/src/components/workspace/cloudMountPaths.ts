// Shared path helpers for cloud mount points. Mirrors the server-side rules in
// plugin/src/tools/workspace-mounts.ts: mount paths are slash-separated with no
// leading/trailing slashes, "" means root, and shares must never nest.

import type { StorageProvider, WorkspaceMountPoint, WorkspaceRemote } from "@/gateway/jobsApi";

export type MountPathRelation = "same" | "inside" | "contains";

const PROVIDER_LABELS: Record<StorageProvider, string> = {
  gdrive: "Google Drive",
  dropbox: "Dropbox",
  onedrive: "OneDrive",
  box: "Box",
  webdav: "WebDAV",
  s3: "S3 storage",
  sftp: "SFTP",
};

export function providerLabel(provider: StorageProvider): string {
  return PROVIDER_LABELS[provider] ?? provider;
}

function segmentsOf(path: string): string[] {
  return path ? path.split("/") : [];
}

/** Relation of `a` to `b` ("" = root): same/inside/contains, or null when disjoint. */
export function mountPathRelation(a: string, b: string): MountPathRelation | null {
  const segsA = segmentsOf(a);
  const segsB = segmentsOf(b);
  const shared = Math.min(segsA.length, segsB.length);
  for (let i = 0; i < shared; i++) {
    if (segsA[i] !== segsB[i]) return null;
  }
  if (segsA.length === segsB.length) return "same";
  return segsA.length > segsB.length ? "inside" : "contains";
}

export type MountCoverage =
  | { kind: "free" }
  /** The path itself is already synced (same folder or inside a synced one). */
  | { kind: "covered"; mount: WorkspaceMountPoint }
  /** The path contains an already-synced folder, so attaching it would swallow that share. */
  | { kind: "contains"; mount: WorkspaceMountPoint };

/** How an existing set of mounts on the same remote covers a candidate cloud path. */
export function mountCoverage(remotePath: string, mountsOnRemote: WorkspaceMountPoint[]): MountCoverage {
  for (const mount of mountsOnRemote) {
    const relation = mountPathRelation(remotePath, mount.remotePath);
    if (relation === "same" || relation === "inside") return { kind: "covered", mount };
  }
  for (const mount of mountsOnRemote) {
    if (mountPathRelation(remotePath, mount.remotePath) === "contains") return { kind: "contains", mount };
  }
  return { kind: "free" };
}

/**
 * Local container folder for a remote's synced folders, e.g. "Google Drive".
 * Cloud paths mirror underneath it, so a share never lands on the workspace root.
 */
export function remoteContainerName(remote: WorkspaceRemote): string {
  const base = (remote.label || providerLabel(remote.provider)).trim() || "Cloud Drive";
  return base.replace(/[\\/]+/g, "-");
}

/** Workspace-relative local sub-path for a cloud folder synced under the remote's container. */
export function localSubPathFor(remote: WorkspaceRemote, remotePath: string): string {
  const container = remoteContainerName(remote);
  return remotePath ? `${container}/${remotePath}` : container;
}
