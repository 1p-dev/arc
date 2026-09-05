import {
  sessionIndexGet,
  sessionIndexSetProjectIds,
  sessionIndexSetProjectIdsAsync,
  type SessionProjectAssignment,
} from "../chat-catalog/session-index.js";
import { appendSystemEntry, type AppendSystemEntryResult } from "../gateway/system-entry.js";
import { emitSessionIndexUpdated } from "../infra/domain-events/publishers.js";
import { getProject, getSessionProjectId } from "../projects/store.js";
import { clearSessionSkillStateForProjectChange, type ClearedSessionSkillState } from "./session-skill-state.js";

export type SessionProjectChange = SessionProjectAssignment & {
  previousProjectName: string | null;
  projectName: string | null;
  clearedSkillState: ClearedSessionSkillState;
  notice: AppendSystemEntryResult;
};

/**
 * Stamp a newly-created chat before its first turn. This deliberately does not
 * clear skills or append a moved-chat notice because no prior Project context
 * has been used. Existing chats must use changeSessionProject instead.
 */
export function assignInitialSessionProject(sessionKey: string, projectId: string): SessionProjectAssignment {
  const key = sessionKey.trim();
  if (!key) {
    throw new Error("session_key_required");
  }
  const targetProjectId = projectId.trim();
  if (!targetProjectId) {
    throw new Error("project_id_required");
  }
  const existing = sessionIndexGet(key);
  const started =
    existing !== null &&
    (existing.messageCount > 0 ||
      existing.totalTokens > 0 ||
      existing.firstText !== null ||
      existing.lastText !== null ||
      existing.firstTextAt !== null ||
      existing.lastTextAt !== null);
  if (started && getSessionProjectId(key) !== targetProjectId) {
    throw new Error("session_already_started_use_set_project");
  }
  const assignment = sessionIndexSetProjectIds([key], targetProjectId)[0];
  emitSessionIndexUpdated(key, {
    action: "project",
    projectId: assignment.projectId,
    initial: true,
  });
  return assignment;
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
 * The project store and session index move first. Every changed chat then has
 * its project-sensitive skill state cleared and receives a durable transcript
 * notice. `appendSystemEntry` is transcript-only: this function never submits a
 * user message or starts an agent turn.
 */
export async function changeSessionProjects(sessionKeys: string[], projectId: string): Promise<SessionProjectChange[]> {
  // Async caller, so the wait for a competing writer's lock is awaited rather
  // than spun on the event-loop thread. See sessionIndexSetProjectIdsAsync.
  const assignments = await sessionIndexSetProjectIdsAsync(sessionKeys, projectId);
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
    const notice = appendSystemEntry({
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

export async function changeSessionProject(
  sessionKey: string,
  projectId: string,
): Promise<SessionProjectChange | null> {
  return (await changeSessionProjects([sessionKey], projectId))[0] ?? null;
}
