import {
  bulkMembership,
  getSessionProjectId,
  listProjectsForEntity,
} from "openclaw/plugin-sdk/projects";

type NotificationSource =
  | { kind: "agent"; sessionKey?: string }
  | { kind: "job"; jobId: string }
  | { kind: string; [key: string]: unknown };

export function projectIdForJobNotification(jobId: string): string | undefined {
  if (!jobId.trim()) return undefined;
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
  return undefined;
}
