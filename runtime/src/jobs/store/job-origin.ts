import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { isMessageOrigin, type MessageOrigin } from "../../sessions/message-origin.js";
import { originFromLegacyDeviceDenial } from "../../sessions/session-origin.js";
import { getJobIdForSession } from "./jobs.js";

/**
 * The origin of the job a coordinator or worker session works for, if any
 * (`sessions/message-origin.ts`).
 *
 * A job carries the origin of the turn that created it (`Job.origin`), and when
 * that is outside its sessions are judged by it whoever runs the job later.
 * The session's job is the registry's answer (`getJobIdForSession`), so a
 * resumed session stays covered. A device denial an older build wrote on the
 * job reads as the outside origin it stood for.
 *
 * A session no job owns, or a job with neither, has none. A store that throws
 * is left to throw, so the caller can refuse rather than guess.
 */
export function readJobOriginForSession(sessionKey: string): MessageOrigin | undefined {
  const jobId = getJobIdForSession(sessionKey);
  if (!jobId) {
    return undefined;
  }
  const row = getOrchestrationDb().prepare("SELECT origin, operatorDeviceDenial FROM jobs WHERE id = ?").get(jobId) as
    | { origin?: string | null; operatorDeviceDenial?: string | null }
    | undefined;
  if (isMessageOrigin(row?.origin)) {
    return row.origin;
  }
  const legacy = row?.operatorDeviceDenial?.trim();
  return legacy ? originFromLegacyDeviceDenial(legacy) : undefined;
}
