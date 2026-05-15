/**
 * save_memory -- zero-friction tool for appending one-line lessons either
 * to `engram/memory.md` Core (default) or to a specific skill's NOTES.md.
 *
 * Purpose: step 3 of the agent loop (save mistakes and learnings) has a
 * compliance problem. Agents read the prose rules and rationalise skipping
 * them because "updating a skill" or "editing engram/memory.md" is too many
 * steps. This tool collapses that to one call: `save_memory({ lesson: "..." })`.
 *
 * When a tool call fails, the inline hint and the system-prompt warning both
 * explicitly name this tool. Calling it (a) counts as the save the agent was
 * supposed to do, (b) clears the failure tracker for the session, (c) is
 * named so the LLM treats it as an action it can take, not a rule to follow.
 *
 * If the lesson is about a specific skill (a misleading instruction, a
 * missing edge case, a workflow refinement), pass `skill` to route the
 * entry to `<skill-dir>/NOTES.md`. The notes ride with the skill: every
 * future `skills_load` of that skill returns the SKILL.md plus the
 * accumulated notes. This is the right home for skill-scoped lessons --
 * engram/memory.md is for project-wide context that no single skill owns.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { clearFailures } from "../turn-failures.js";
import { resolveSkill } from "../skill-resolution.js";

function ok(data: Record<string, unknown>) {
  return { status: "ok", ...data };
}

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

const CORE_MARKER = "## Core";

/**
 * Append the lesson to the `## Core` section of engram/memory.md. Creates
 * the file with a minimal header if it doesn't exist. Inserts new entries
 * at the top of the Core section so recent lessons are most visible.
 */
async function appendToCore(memoryPath: string, entry: string): Promise<void> {
  await fs.mkdir(path.dirname(memoryPath), { recursive: true });

  let existing = "";
  try {
    existing = await fs.readFile(memoryPath, "utf-8");
  } catch { /* missing -- seed it */ }

  if (!existing.includes(CORE_MARKER)) {
    existing = (existing.trim() + `\n\n${CORE_MARKER}\n\n`).trimStart();
  }

  const markerIdx = existing.indexOf(CORE_MARKER);
  const afterMarker = markerIdx + CORE_MARKER.length;
  const insertAt = existing.indexOf("\n", afterMarker) + 1;

  const updated =
    existing.slice(0, insertAt) +
    `\n${entry}\n` +
    existing.slice(insertAt);

  await fs.writeFile(memoryPath, updated, "utf-8");
}

const NOTES_HEADER = (skillName: string) =>
  `# Skill Notes: ${skillName}\n\nAppend-only lessons learned about this skill across sessions. \`skills_load\` surfaces this file under a "Skill Notes" section every time the skill is loaded. Newest entries are at the top.\n`;

const MONTHS_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return "th";
  switch (n % 10) {
    case 1: return "st";
    case 2: return "nd";
    case 3: return "rd";
    default: return "th";
  }
}

/** Format a date as e.g. "May 5th 2026" -- 3-letter month, ordinal day, year. */
function formatFriendlyDate(d: Date): string {
  const day = d.getDate();
  return `${MONTHS_SHORT[d.getMonth()]} ${day}${ordinal(day)} ${d.getFullYear()}`;
}

/**
 * Append a lesson to <skill-dir>/NOTES.md. Creates the file with a header
 * if missing. New entries go at the top so the freshest lesson surfaces
 * first when skills_load reads it back.
 */
async function appendToSkillNotes(notesPath: string, skillName: string, entry: string): Promise<void> {
  let existing = "";
  try {
    existing = await fs.readFile(notesPath, "utf-8");
  } catch { /* missing -- seed it */ }

  if (!existing.trim()) {
    await fs.writeFile(notesPath, `${NOTES_HEADER(skillName)}\n${entry}\n`, "utf-8");
    return;
  }

  const headerEnd = existing.indexOf("\n\n");
  const insertAt = headerEnd >= 0 ? headerEnd + 2 : existing.length;
  const updated =
    existing.slice(0, insertAt) +
    `${entry}\n` +
    existing.slice(insertAt);

  await fs.writeFile(notesPath, updated, "utf-8");
}

export function createSaveMemoryTool(workspaceDir?: string, sessionKey?: string, agentId?: string) {
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Save a one-line lesson. Two routes: (1) pass `skill` to append the lesson to that skill's NOTES.md -- the right home for any correction, edge case, or refinement that future agents loading the skill should see; skills_load surfaces NOTES.md alongside SKILL.md every time. (2) Omit `skill` to append a project-wide note to engram/memory.md Core -- use only when the lesson is workspace/operator-specific and not tied to any one skill. When in doubt and a skill is involved, pass `skill`.",
    parameters: {
      type: "object",
      required: ["lesson"],
      properties: {
        lesson: {
          type: "string",
          description:
            "One clear sentence describing what to remember. Start with the context (what tool/skill/task), then the correction or insight. Good: 'exec with SSH + nested curl: use heredoc (cat <<EOF ... EOF) not one-liner quoting to avoid unexpected-EOF errors.' Bad: 'nested quotes are tricky'.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this lesson belongs to (e.g. 'flowdown-compiler-node', 'frontend-design'). When set, the lesson is appended to that skill's NOTES.md and travels with the skill. Resolution matches skills_load (workspace > role > global > child).",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the lesson, e.g. [mistake], [preference], [decision], [fact], [workflow], [tool behaviour]. Free-form -- pick whatever short label best categorises the lesson. No enum, so existing tags in skill NOTES.md (which may use any label) can be matched.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const lesson = typeof params.lesson === "string" ? params.lesson.trim() : "";
        if (!lesson) return err("invalid_lesson", "lesson must be a non-empty string");
        if (lesson.length > 1200) return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");

        const skillName = typeof params.skill === "string" ? params.skill.trim() : "";
        const kind = typeof params.kind === "string" ? params.kind : "note";
        const now = new Date();

        if (skillName) {
          const resolved = await resolveSkill(skillName, workspaceDir, agentId);
          if (!resolved) {
            return err(
              "skill_not_found",
              `skill '${skillName}' not resolvable. Use skills_search to find the exact name, or omit \`skill\` to save to engram/memory.md instead.`,
            );
          }

          const skillEntry = `- ${formatFriendlyDate(now)} [${kind}] ${lesson}`;
          const notesPath = path.join(resolved.dir, "NOTES.md");
          await appendToSkillNotes(notesPath, skillName, skillEntry);

          if (sessionKey) clearFailures(sessionKey);

          return ok({
            saved: true,
            target: "skill_notes",
            skill: skillName,
            source: resolved.source,
            path: notesPath,
            entry: skillEntry,
            message: `Saved to ${skillName}/NOTES.md (${resolved.source}). Future skills_load calls for '${skillName}' will surface this lesson under "Skill Notes".`,
          });
        }

        if (!workspaceDir) return err("no_workspace", "workspace not resolved; cannot determine engram/memory.md path");

        const isoDate = now.toISOString().slice(0, 10);
        const coreEntry = `- ${isoDate} [${kind}] ${lesson}`;
        const memoryPath = path.join(workspaceDir, "engram", "memory.md");
        await appendToCore(memoryPath, coreEntry);

        if (sessionKey) clearFailures(sessionKey);

        return ok({
          saved: true,
          target: "engram_core",
          path: memoryPath,
          entry: coreEntry,
          message: `Saved to engram/memory.md Core. Reminder: this only helps your future sessions in this project. If the lesson is tied to a specific skill, pass \`skill\` next time so it lands in <skill>/NOTES.md and reaches every agent loading that skill.`,
        });
      } catch (error) {
        return err("save_failed", (error as Error).message);
      }
    },
  };
}
