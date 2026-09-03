import { getJob } from "../../jobs/store/jobs.js";
import { listRuns } from "../../jobs/store/runs.js";
import { listTasks } from "../../jobs/store/tasks.js";

export type TeamChatPostFn = (params: {
  fromSessionKey: string;
  targetSessionKey: string;
  message: string;
  jobId?: string;
  taskId?: string;
  idempotencyKey?: string;
}) => Promise<{
  postId: string;
  threadId: string;
  sessionKey?: string;
  teamChatMessages?: Array<Record<string, unknown>>;
}>;

export type TeamChatSendFn = (params: {
  fromSessionKey: string;
  targetSessionKey: string;
  message: string;
  jobId?: string;
  taskId?: string;
  replyTo?: string[];
  idempotencyKey?: string;
}) => Promise<{
  status: "accepted";
  runId: string;
  replyId: string;
  deliveryId: string;
  threadId: string;
  sessionKey?: string;
  teamChatMessages?: Array<Record<string, unknown>>;
}>;

export async function resolveJobAgentSession(jobId: string, agentId: string): Promise<string | undefined> {
  const job = await getJob(jobId);
  if (!job) {
    return undefined;
  }
  if (job.team.coordinator.agentId === agentId) {
    if (job.team.coordinator.sessionKey) {
      return job.team.coordinator.sessionKey;
    }
    const runs = await listRuns(jobId);
    return [...runs].toReversed().find((run) => run.coordinatorSessionKey)?.coordinatorSessionKey;
  }

  const tasks = (await listTasks(jobId))
    .filter((task) => task.assignedTo === agentId && task.sessionKey)
    .toSorted((left, right) => {
      const leftActive = left.status === "claimed" ? 1 : 0;
      const rightActive = right.status === "claimed" ? 1 : 0;
      if (leftActive !== rightActive) {
        return rightActive - leftActive;
      }
      return (right.claimedAt ?? right.createdAt).localeCompare(left.claimedAt ?? left.createdAt);
    });
  return tasks[0]?.sessionKey;
}

export function formatTeammatePost(subject: string | undefined, body: string): string {
  const cleanSubject = subject?.trim();
  return cleanSubject ? `${cleanSubject}\n\n${body.trim()}` : body.trim();
}
