// What a synced cloud folder's row says about it: the folder's name, its
// direction in words and where its last sync stands. Pure, so the row and its
// tests read the same sentences.

import type { WorkspaceMountPoint } from "@/gateway/jobsApi";
import { formatRelative } from "@/lib/automations";
import { stripAnsi } from "@/lib/text";

export type MountStatusTone = "done" | "running" | "failed" | "quiet";

export type MountStatus = { tone: MountStatusTone; label: string; title?: string };

export const MOUNT_DIRECTION_LABEL: Record<WorkspaceMountPoint["direction"], string> = {
  bisync: "Two-way",
  pull: "Download only",
  push: "Upload only",
};

/** The cloud folder's own name, its last path segment; the whole drive when it has none. */
export function mountFolderName(mount: Pick<WorkspaceMountPoint, "remotePath">): string {
  const segments = mount.remotePath.split("/").filter(Boolean);
  return segments.at(-1) ?? "Entire drive";
}

/**
 * Where the last sync stands. A collision (a duplicate run skipped) and a
 * result that expired unread (a restart mid-sync) are quiet, never "failed"
 * and never "synced".
 */
export function mountStatus(mount: Pick<WorkspaceMountPoint, "lastSync">, now: number): MountStatus {
  const sync = mount.lastSync;
  if (!sync) {
    return { tone: "quiet", label: "Never synced" };
  }
  if (sync.status === "running") {
    return { tone: "running", label: "Syncing…" };
  }
  const at = Date.parse(sync.completedAt ?? sync.startedAt);
  const ago = Number.isFinite(at) ? ` ${formatRelative(at, now)}` : "";
  if (sync.status === "failed") {
    if (sync.errorKind === "collision") {
      return { tone: "quiet", label: `Skipped${ago}`, ...(sync.friendlyError ? { title: sync.friendlyError } : {}) };
    }
    const title = sync.friendlyError ?? (sync.error ? stripAnsi(sync.error) : undefined);
    return { tone: "failed", label: `Failed${ago}`, ...(title ? { title } : {}) };
  }
  if (sync.status === "unknown") {
    return {
      tone: "quiet",
      label: `Finished, unconfirmed${ago}`,
      ...(sync.friendlyError ? { title: sync.friendlyError } : {}),
    };
  }
  return { tone: "done", label: `Synced${ago}` };
}

/** The classified sentence under a failed folder, never raw rclone output; the raw text is its title. */
export function mountFailureLine(
  mount: Pick<WorkspaceMountPoint, "lastSync">,
): { text: string; quiet: boolean; title?: string } | null {
  const sync = mount.lastSync;
  if (sync?.status !== "failed" || !(sync.friendlyError || sync.error)) {
    return null;
  }
  return {
    text: sync.friendlyError ?? stripAnsi(sync.error ?? ""),
    quiet: sync.errorKind === "collision",
    ...(sync.error ? { title: stripAnsi(sync.error) } : {}),
  };
}
