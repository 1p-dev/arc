import type { WorkspaceDeletion } from "@/gateway/jobsApi";

/** What both workspace pages ask before a delete: what goes, and what stays. */
export function workspaceDeleteQuestion(name: string): string {
  return `Delete workspace "${name}"? This removes its cloud folder connections and its search index. The files on disk are not deleted.`;
}

/** What to say once the workspace is gone. A search index that was not confirmed removed is a warning. */
export function workspaceDeletedNotice(
  name: string,
  deletion: WorkspaceDeletion,
): { tone: "success" | "warning"; text: string } {
  return deletion.foldProject?.outcome === "failed"
    ? {
        tone: "warning",
        text: `Deleted "${name}", but its search index could not be confirmed as removed. What was indexed may still be stored.`,
      }
    : { tone: "success", text: `Deleted "${name}".` };
}
