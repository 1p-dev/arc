import {
  sessionIndexGet,
  sessionIndexSetProjectIdsAsync,
  type SessionProjectAssignment,
} from "../chat-catalog/session-index.js";
import { bindChatSessionIdentity } from "../chat-catalog/store.js";
import { appendSystemEntryWarm, type AppendSystemEntryResult } from "../gateway/system-entry.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runPlayerOneDbWrite } from "../player-one-db/database.js";
import { isSqliteBusyError } from "../player-one-db/write-slot.js";
import { getProject, getSessionProjectId } from "../projects/store.js";
import { loadSessionMetaPoint } from "./session-files.js";
import { clearSessionSkillStateForProjectChange, type ClearedSessionSkillState } from "./session-skill-state.js";

const log = createSubsystemLogger("sessions/project");

export type SessionProjectChange = SessionProjectAssignment & {
  previousProjectName: string | null;
  projectName: string | null;
  clearedSkillState: ClearedSessionSkillState;
  notice: AppendSystemEntryResult;
};

/** Whether the chat has had any turn, token or text: a chat that has not may still be filed without a moved-chat notice. */
export function isSessionStarted(sessionKey: string): boolean {
  const existing = sessionIndexGet(sessionKey);
  return (
    existing !== null &&
    (existing.messageCount > 0 ||
      existing.totalTokens > 0 ||
      existing.firstText !== null ||
      existing.lastText !== null ||
      existing.firstTextAt !== null ||
      existing.lastTextAt !== null)
  );
}

/**
 * Name the chat's session id in the catalogue row the stamp may have just
 * made. A chat created with its project has a stored session before it has a
 * row, so the row began with no id, and Trash refused the chat until its first
 * turn. Only a blank id is filled; a chat with no stored session keeps the
 * blank, and its first turn names it. Best effort: the chat is filed either way.
 */
async function nameSessionInCatalogue(sessionKey: string): Promise<void> {
  try {
    const sessionId = loadSessionMetaPoint(sessionKey)?.sessionId?.trim();
    const agentId = sessionIndexGet(sessionKey)?.agentId;
    if (sessionId && agentId) {
      await runPlayerOneDbWrite(() => bindChatSessionIdentity({ sessionKey, sessionId, agentId }));
    }
  } catch (error) {
    log.warn("a new chat's session id was not recorded in the catalogue", {
      evt: "new-chat-session-id-not-recorded",
      session: sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Stamp a newly-created chat before its first turn. This deliberately does not
 * clear skills or append a moved-chat notice because no prior Project context
 * has been used. Existing chats must use changeSessionProject instead.
 *
 * Asynchronous because the write is. The 193 lane left this on the connection's
 * blocking `busy_timeout` because the shakedown evidence named the reassignment
 * RPC and not this one, and because making it `async` ripples through an
 * injected-dependency contract. That reasoning does not survive a second
 * reading: the pragma's wait is a sleep-retry loop on the event-loop thread,
 * measured here at 4983 ms of dead loop against a nine-second cross-process
 * holder, and it is the same 1p.db connection whichever caller reaches it.
 * A stamp that no evidence has named yet is still a stamp that can stop the
 * process for five seconds; the ripple is four call sites and a type.
 */
export async function assignInitialSessionProject(
  sessionKey: string,
  projectId: string,
): Promise<SessionProjectAssignment> {
  const key = sessionKey.trim();
  if (!key) {
    throw new Error("session_key_required");
  }
  const targetProjectId = projectId.trim();
  if (!targetProjectId) {
    throw new Error("project_id_required");
  }
  if (isSessionStarted(key) && getSessionProjectId(key) !== targetProjectId) {
    throw new Error("session_already_started_use_set_project");
  }
  const assignment = (await sessionIndexSetProjectIdsAsync([key], targetProjectId))[0];
  await nameSessionInCatalogue(key);
  emitSessionIndexUpdated(key, {
    action: "project",
    projectId: assignment.projectId,
    initial: true,
  });
  return assignment;
}

/** How long to wait before the one retry below. */
const PROJECT_ASSIGNMENT_RETRY_PAUSE_MS = 250;

/**
 * The assignment, with one retry after a lost lock race.
 *
 * `sessionIndexSetProjectIdsAsync` waits out a competing writer for five
 * seconds and then raises the same `SQLITE_BUSY` the connection's pragma would
 * have raised. That refusal reaches the RPC caller as an error, which is
 * correct and must stay -- a contended write must never answer with a silent
 * success or with nothing at all. But a five-second convoy is a transient, and
 * making the operator repeat the call by hand is a poor answer to one.
 *
 * Exactly one retry, off the event loop. The body takes the write lock with
 * `BEGIN IMMEDIATE` as its first act and rolls both stores back on failure, so
 * an attempt that lost the race changed nothing and the assignment it
 * recomputes is idempotent. A second refusal is the caller's to see.
 */
async function assignProjectWithOneRetry(
  sessionKeys: string[],
  projectId: string,
): Promise<SessionProjectAssignment[]> {
  try {
    return await sessionIndexSetProjectIdsAsync(sessionKeys, projectId, { withTeams: true });
  } catch (error) {
    if (!isSqliteBusyError(error)) {
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, PROJECT_ASSIGNMENT_RETRY_PAUSE_MS));
    return await sessionIndexSetProjectIdsAsync(sessionKeys, projectId, { withTeams: true });
  }
}

function projectChangeNoticeText(previousProjectName: string | null, projectName: string | null): string {
  const previous = previousProjectName ?? "the previous project";
  const next = projectName ?? "the destination project";
  return [
    `This chat moved from project "${previous}" to "${next}".`,
    `The next base prompt and all skill resolution now use "${next}".`,
    "Session-loaded skills were cleared because the destination may contain different skills with the same names.",
    "Re-check and reload any task-specific skills you still need before continuing.",
  ].join(" ");
}

/**
 * Authoritative plugin-side chat reassignment path.
 *
 * A chat moves with its team: the lead and every helper chat under the same
 * root, whichever of them was named (`sessionIndexTeamKeys`). The team is one
 * assignment, so a failure moves none of it, and every moved chat gets the
 * notice and the change event a single moved chat gets.
 *
 * The project store and session index move first. Every changed chat then has
 * its project-sensitive skill state cleared and receives a durable transcript
 * notice. `appendSystemEntryWarm` is transcript-only: this function never submits a
 * user message or starts an agent turn.
 */
export async function changeSessionProjects(sessionKeys: string[], projectId: string): Promise<SessionProjectChange[]> {
  const assignments = await assignProjectWithOneRetry(sessionKeys, projectId);
  const changed: SessionProjectChange[] = [];

  for (const assignment of assignments) {
    if (!assignment.changed) {
      continue;
    }
    const row = sessionIndexGet(assignment.sessionKey);
    const previousProjectName = getProject(assignment.previousProjectId)?.name ?? null;
    const projectName = getProject(assignment.projectId)?.name ?? null;
    const clearedSkillState = await clearSessionSkillStateForProjectChange(
      row?.agentId ?? "main",
      assignment.sessionKey,
    );
    const changedAt = Date.now();
    // Warmed: the synchronous writer loads and parses the whole transcript, and
    // `session_index.setProjects` does that once per moved chat. At 0.3.193 the
    // RPC answered in 4607 ms and 7454 ms, each exactly spanning an
    // `[event-loop] blocked` warning; the 193 lane took the SQLite half of that
    // off the loop and this takes the transcript half. Not the session-lane
    // writer: the `project` tool reaches here from inside the lane of the very
    // session it is moving.
    const notice = await appendSystemEntryWarm({
      sessionKey: assignment.sessionKey,
      type: "system-notice",
      severity: "info",
      text: projectChangeNoticeText(previousProjectName, projectName),
      rollupKey: "project-assignment",
      idempotencyKey: `project-assignment:${assignment.sessionKey}:${assignment.previousProjectId}:${assignment.projectId}:${changedAt}`,
      data: {
        source: "project-assignment",
        previousProjectId: assignment.previousProjectId,
        previousProjectName,
        projectId: assignment.projectId,
        projectName,
        clearedLoadedSkills: clearedSkillState.loadedSkills,
        clearedSkillsSnapshot: clearedSkillState.hadSkillsSnapshot,
      },
    });
    emitSessionIndexUpdated(assignment.sessionKey, {
      action: "project",
      projectId: assignment.projectId,
    });
    changed.push({
      ...assignment,
      previousProjectName,
      projectName,
      clearedSkillState,
      notice,
    });
  }
  return changed;
}

/** One chat's move, which carries its team; answers that chat's own change. */
export async function changeSessionProject(
  sessionKey: string,
  projectId: string,
): Promise<SessionProjectChange | null> {
  const key = sessionKey.trim();
  return (await changeSessionProjects([key], projectId)).find((change) => change.sessionKey === key) ?? null;
}
