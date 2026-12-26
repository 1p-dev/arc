/**
 * Which project a notification belongs to.
 *
 * Moved from the plugin in plugin-migration chunk 16 (`src/notification-projects.ts`);
 * the bodies are the plugin's. It reached the project store through the
 * `player-one/plugin-sdk/projects` seam, which re-exports `projects/store.ts`, so the
 * import beside it here is the same three functions.
 */
import { getRun } from "../flowdown/store/runs.js";
import { bulkMembership, getSessionProjectId, listProjectsForEntity } from "./store.js";

type NotificationSource =
  | { kind: "agent"; sessionKey?: string }
  | { kind: "job"; jobId: string }
  | { kind: "flow"; runId: string }
  | { kind: string; [key: string]: unknown };

export function projectIdForJobNotification(jobId: string): string | undefined {
  if (!jobId.trim()) {
    return undefined;
  }
  return listProjectsForEntity("job", jobId)[0]?.id;
}

export function projectIdsForJobNotifications(jobIds: string[]): Map<string, string> {
  const memberships = bulkMembership("job");
  return new Map(
    jobIds.flatMap((jobId) => {
      const projectId = memberships[jobId]?.[0];
      return projectId ? [[jobId, projectId] as const] : [];
    }),
  );
}

export function projectIdForOperatorRequest(source: NotificationSource): string | undefined {
  if (source.kind === "agent") {
    const sessionKey = typeof source.sessionKey === "string" ? source.sessionKey.trim() : "";
    return sessionKey ? getSessionProjectId(sessionKey) : undefined;
  }
  if (source.kind === "job") {
    const jobId = typeof source.jobId === "string" ? source.jobId : "";
    return projectIdForJobNotification(jobId);
  }
  if (source.kind === "flow") {
    const runId = typeof source.runId === "string" ? source.runId.trim() : "";
    const projectId = runId ? getRun(runId)?.projectId?.trim() : "";
    return projectId || undefined;
  }
  if (source.kind === "system") {
    const projectId = "projectId" in source && typeof source.projectId === "string" ? source.projectId.trim() : "";
    return projectId || undefined;
  }
  return undefined;
}

/** Is this entry about the whole installation, not one project? Only Arc's own code marks a source so. */
export function isInstallationWideSource(source: NotificationSource): boolean {
  return (
    source.kind === "system" &&
    "installationWide" in source &&
    source.installationWide === true &&
    projectIdForOperatorRequest(source) === undefined
  );
}
