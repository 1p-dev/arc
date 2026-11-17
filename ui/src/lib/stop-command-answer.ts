/**
 * The runtime's answer to a stop typed as a message ("stop", "/stop" and the
 * like, read by the runtime's own stop-command check): it stops the running
 * turn, writes nothing into the chat and names no run of its own, so it
 * carries `aborted` and `runIds` but no `runId`. A send that gets this answer
 * went through. It is not a failed send to put back in the queue.
 */
export function isStopCommandAnswer(payload: unknown): boolean {
  if (!payload || typeof payload !== "object") return false;
  const answer = payload as { ok?: unknown; runId?: unknown; aborted?: unknown; runIds?: unknown };
  return (
    answer.ok === true &&
    answer.runId === undefined &&
    typeof answer.aborted === "boolean" &&
    Array.isArray(answer.runIds)
  );
}
