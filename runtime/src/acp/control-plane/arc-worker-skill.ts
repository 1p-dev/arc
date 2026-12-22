/**
 * The `arc-worker` skill as a harness in an arc is given it on its first
 * prompt or in its hand-over: a harness is a worker there, and it takes no
 * pins, so its role skill travels in its instructions (arc skills redesign,
 * 24 Nov 2026: arc-worker replaced arc-harness). The skill's body and its notes, from the loader
 * context_search inlines skills with (`search/hydrate/skill.runtime.ts`), so
 * the text is never copied and a note on the skill reaches every harness. It
 * resolves for the harness's own agent and its workspace, as that search does,
 * so the agent's own notes and a workspace copy of the skill come with it.
 *
 * It is carried rather than named by a path: a harness on a paired computer
 * cannot read the gateway's disk (T-7b503022539d), so the source line, which
 * names the file there, is left out too.
 */

import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { loadConfig } from "../../config/config.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";

const log = createSubsystemLogger("mcp");

type SkillRuntimeModule = typeof import("../../search/hydrate/skill.runtime.js");

let skillRuntimePromise: Promise<SkillRuntimeModule> | null = null;

function loadSkillRuntime(): Promise<SkillRuntimeModule> {
  skillRuntimePromise ??= import("../../search/hydrate/skill.runtime.js").catch((err: unknown) => {
    skillRuntimePromise = null;
    throw err;
  });
  return skillRuntimePromise;
}

export const ARC_WORKER_SKILL = "arc-worker";
export const ARC_CODING_SKILL = "arc-coding";
export const ARC_CODING_WORKER_HEADING = "For the worker";

/**
 * Extracts one level-2 markdown section by exact heading text (for example "For the worker") up to the next `## `
 * heading, while keeping any `## Skill notes from ...` sections appended by `formatSkillBody`. Returns undefined when
 * the heading is absent so callers never silently inline an unrelated section.
 */
export function extractSkillSection(body: string, heading: string): string | undefined {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const wanted = `## ${heading}`;
  const start = lines.findIndex((line) => line.trim() === wanted);
  if (start === -1) {
    return undefined;
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start, end).join("\n").trim();
  const notesStart = lines.findIndex((line, i) => i >= end && line.startsWith("## Skill notes from "));
  const notes = notesStart === -1 ? "" : lines.slice(notesStart).join("\n").trim();
  return [section, notes].filter(Boolean).join("\n\n") || undefined;
}

/**
 * Loads a named skill's text with its notes, resolved for the harness's own agent; undefined when it does not resolve
 * or cannot be read, so a missing skill never fails the session's start.
 */
export async function loadArcHarnessSkill(sessionKey: string, skillName: string): Promise<string | undefined> {
  const missingEvt = skillName === ARC_WORKER_SKILL ? "arc_worker_skill_missing" : "arc_skill_missing";
  const failedEvt = skillName === ARC_WORKER_SKILL ? "arc_worker_skill_failed" : "arc_skill_failed";
  const skillField = skillName === ARC_WORKER_SKILL ? "" : ` skill=${skillName}`;
  try {
    const { loadSkillBody } = await loadSkillRuntime();
    const agentId = resolveAgentIdFromSessionKey(sessionKey);
    const loaded = await loadSkillBody(
      { agentId, sessionKey, workspaceDir: resolveAgentWorkspaceDir(loadConfig(), agentId) },
      skillName,
      { omitSource: true },
    );
    if (!loaded) {
      log.warn(`evt=${missingEvt} session=${sessionKey}${skillField}`);
    }
    return loaded?.body.trim() || undefined;
  } catch (error) {
    log.warn(`evt=${failedEvt} session=${sessionKey}${skillField} error=${formatErrorMessage(error)}`);
    return undefined;
  }
}

/**
 * The `arc-worker` skill's text with its notes, resolved for the harness's own agent; undefined when it does not
 * resolve or cannot be read, which leaves the session the words a harness outside an arc is told rather than fail its
 * start.
 */
export async function loadArcWorkerSkill(sessionKey: string): Promise<string | undefined> {
  return await loadArcHarnessSkill(sessionKey, ARC_WORKER_SKILL);
}

/**
 * The worker section (`## For the worker`, plus any attached skill notes) of `arc-coding`, resolved for the harness's
 * own agent; undefined when the skill or its worker heading does not resolve.
 */
export async function loadArcCodingWorkerSkill(sessionKey: string): Promise<string | undefined> {
  const body = await loadArcHarnessSkill(sessionKey, ARC_CODING_SKILL);
  return body ? extractSkillSection(body, ARC_CODING_WORKER_HEADING) : undefined;
}
