/**
 * Shared skill-injection helpers used by sub-agent verbs that auto-prepend
 * skill bodies to LLM-bound prompts/goals.
 *
 * Used by:
 *   - flow.runtime.callAgent  (one-shot LLM call via callAgentText/Json)
 *   - flow.runtime.askAgent   (typed ask routed through callAgent)
 *   - flow.runtime.askHuman   (typed ask routed through a mediator session)
 *
 * Pattern: caller passes `skills: string[]`. We resolve each name via
 * `resolveSkill()` (workspace → role → global → child catalogue), then
 * format the bodies as an instructional preamble that gets prepended
 * to whatever the caller's prompt/goal is. The bound LLM reads the
 * bodies as guidance; it is NOT instructed to call `skills_load`.
 *
 * Replaces the deprecated `skillPreamble → skills_load` pattern that
 * leaked `<skills_load>` markup into agent output (2026-05-17
 * zendesk-draft-replies bug). See
 * runtime/assets/skill-data/flowdown-compiler-credentials/SKILL.md § 6 and
 * engram/inbox/2026-05-18-skills-as-runtime-injection.md.
 */

import { resolveSkillWithContext } from "../../../agents/skills/resolution.js";
import type { FlowRun } from "../../../flowdown/lib/types.js";
import { workspaceGet } from "../../../workspaces/manager.js";

export interface ResolvedSkillBody {
  name: string;
  /** "workspace" | "global/<role>" | "global" | "child" | "missing". */
  source: string;
  content: string;
}

export function parseSkillNames(value: unknown): string[] {
  if (value == null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("skills must be an array of skill names");
  }
  const out: string[] = [];
  for (const v of value) {
    if (typeof v !== "string" || !v.trim()) {
      continue;
    }
    const name = v.trim();
    if (!out.includes(name)) {
      out.push(name);
    }
  }
  return out;
}

/**
 * Resolve a list of skill names to {name, source, content} for a run.
 * Looks in the run's workspace local path first (so workspace-scoped
 * skill overrides win), then in role/global/child catalogues.
 *
 * Missing skills get a deterministic placeholder body with source:
 * "missing" so callers don't need to handle a partial-success case
 * — the call continues with whatever's available, and the LLM sees
 * the placeholder explaining the situation.
 */
export async function resolveSkillsForRun(run: FlowRun, names: string[]): Promise<ResolvedSkillBody[]> {
  if (names.length === 0) {
    return [];
  }
  let workspaceDir: string | undefined;
  try {
    const ws = await workspaceGet(run.workspaceId);
    if (ws?.localPath) {
      workspaceDir = ws.localPath;
    }
  } catch {
    // best effort -- a missing workspace just means no workspace-scoped lookup
  }
  const out: ResolvedSkillBody[] = [];
  for (const name of names) {
    const resolved = await resolveSkillWithContext(name, {
      projectId: (run as FlowRun & { projectId?: string }).projectId,
      workspaceDir,
      agentId: run.agentId,
    });
    if (resolved) {
      out.push({ name, source: resolved.source, content: resolved.content });
    } else {
      out.push({
        name,
        source: "missing",
        content: `# ${name}\n\n(Skill body not found at compile or runtime. The artifact declared this skill in config.skills but no SKILL.md was located in the workspace, role, global, or child catalogues. Continue with general best practice.)`,
      });
    }
  }
  return out;
}

/**
 * Format resolved skill bodies as a single instructional preamble. Goes
 * AHEAD of the artifact's prompt/goal so the bound LLM applies the
 * guidance before reading the task. No `<skills_load>` tag -- the body
 * is already here; nothing to call.
 */
export function buildSkillsPreamble(skills: ResolvedSkillBody[]): string {
  if (skills.length === 0) {
    return "";
  }
  const sections = skills.map(
    (s) => `<<< SKILL: ${s.name} (${s.source}) >>>\n${s.content}\n<<< END SKILL: ${s.name} >>>`,
  );
  return [
    "Apply the following skill guidance to your reply. These are the active",
    "operating instructions for this call. Read them before the task block",
    "below; follow them unless the task explicitly overrides. Do not call",
    "skills_load -- the bodies are already provided.",
    "",
    ...sections,
    "",
    "--- TASK ---",
    "",
  ].join("\n");
}
