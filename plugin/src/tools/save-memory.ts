/**
 * save_memory -- zero-friction tool for appending one-line lessons to
 * `engram/memory.md` Core section.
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
 * For richer saves (skill update, full Engram spawn), the agent reads the
 * `agent-memory` skill. This tool is the low-friction default.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { clearFailures } from "../turn-failures.js";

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
    // Seed a minimal structure.
    existing = (existing.trim() + `\n\n${CORE_MARKER}\n\n`).trimStart();
  }

  // Insert the new entry at the top of the Core section (just after the
  // `## Core` header), so the freshest lesson is most visible.
  const markerIdx = existing.indexOf(CORE_MARKER);
  const afterMarker = markerIdx + CORE_MARKER.length;
  // Skip the newline right after the marker.
  const insertAt = existing.indexOf("\n", afterMarker) + 1;

  const updated =
    existing.slice(0, insertAt) +
    `\n${entry}\n` +
    existing.slice(insertAt);

  await fs.writeFile(memoryPath, updated, "utf-8");
}

export function createSaveMemoryTool(workspaceDir?: string, sessionKey?: string) {
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Fallback save: appends a one-line project-local lesson to engram/memory.md Core section. Use ONLY when the lesson is specific to this workspace/operator and would not help other agents. For anything about a tool, API, skill's rules, or a common pattern -- update the relevant skill instead (read the `agent-memory` skill for the how-to). Skill updates reach every agent reading that skill; engram memory only helps your future sessions in this project. When in doubt, prefer the skill update.",
    parameters: {
      type: "object",
      required: ["lesson"],
      properties: {
        lesson: {
          type: "string",
          description:
            "One clear sentence describing what to remember. Start with the context (what tool/skill/task), then the correction or insight. Good: 'exec with SSH + nested curl: use heredoc (cat <<EOF ... EOF) not one-liner quoting to avoid unexpected-EOF errors.' Bad: 'nested quotes are tricky'.",
        },
        kind: {
          type: "string",
          description:
            "Optional tag: 'mistake' (something went wrong), 'preference' (operator stated a preference), 'decision' (operator chose X over Y), 'fact' (new info about user/system), 'workflow' (reusable approach).",
          enum: ["mistake", "preference", "decision", "fact", "workflow"],
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        const lesson = typeof params.lesson === "string" ? params.lesson.trim() : "";
        if (!lesson) return err("invalid_lesson", "lesson must be a non-empty string");
        if (lesson.length > 1200) return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");

        if (!workspaceDir) return err("no_workspace", "workspace not resolved; cannot determine engram/memory.md path");

        const kind = typeof params.kind === "string" ? params.kind : "note";
        const date = new Date().toISOString().slice(0, 10);
        const entry = `- ${date} [${kind}] ${lesson}`;
        const memoryPath = path.join(workspaceDir, "engram", "memory.md");

        await appendToCore(memoryPath, entry);

        // Clear this session's failure tracker -- the agent responded to the
        // nudge, so the system-prompt warning should expire on the next turn.
        if (sessionKey) clearFailures(sessionKey);

        return ok({
          saved: true,
          path: memoryPath,
          entry,
          message: `Saved to engram/memory.md Core section. Reminder: this only helps your future sessions in this project. If the lesson is about a tool, API, skill rules, or a common pattern, update the relevant skill too -- that reaches every agent reading it (see the 'agent-memory' skill for how).`,
        });
      } catch (error) {
        return err("save_failed", (error as Error).message);
      }
    },
  };
}
