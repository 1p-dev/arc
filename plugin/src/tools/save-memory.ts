/**
 * save_memory -- routing + permission guide for the LLM's memory writes.
 *
 * Two response modes:
 *
 * 1. Memory-system route (target_slug set, or no target with content/empty):
 *    The tool does NOT write. It returns a markdown guide:
 *      - target_slug set OR exactly one writable system: full WRITE.md inline
 *        + system root path + audience + purpose.
 *      - Multiple writable systems: a list (slug, root, audience, purpose),
 *        no WRITE.md contents -- the LLM picks one, then calls again with
 *        target_slug.
 *    The LLM then reads WRITE.md, decides the destination path inside the
 *    system root, and writes the file itself via `write` or
 *    `workspace_write_file`. A warning surfaces in every response: not
 *    reading WRITE.md before saving can destabilise the system.
 *
 * 2. Direct-write routes (skill notes / legacy engram core):
 *    The tool DOES write immediately and returns a confirmation.
 *      - `skill` + `lesson` -> append to <skill>/NOTES.md
 *      - `lesson` alone -> append to this workspace's engram/memory.md Core
 *    These are the only routes where save_memory has side effects.
 */

import * as fs from "fs/promises";
import * as path from "path";
import { clearFailures } from "../turn-failures.js";
import { resolveSkill } from "../skill-resolution.js";
import {
  getMemorySystem,
  listMemorySystems,
  readSettings,
  type MemorySystemRow,
} from "../memory-systems.js";
import { isAgentSandboxed } from "../agent-sandbox.js";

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
 * Append a lesson to <skill-dir>/NOTES.md. The file holds only dated bullet
 * entries -- no embedded header. skills_load wraps the contents under a
 * single `## Skill Notes` heading when it surfaces the file. Newest entry
 * goes at the top.
 */
async function appendToSkillNotes(notesPath: string, entry: string): Promise<void> {
  let existing = "";
  try {
    existing = await fs.readFile(notesPath, "utf-8");
  } catch { /* missing -- seed it */ }

  const body = existing.trimStart();
  const next = body ? `${entry}\n${body}` : `${entry}\n`;
  await fs.writeFile(notesPath, next, "utf-8");
}

export function createSaveMemoryTool(workspaceDir?: string, sessionKey?: string, agentId?: string) {
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Routing guide for memory writes. For memory systems, this tool DOES NOT write — it returns the target system's layout (READ.md) and filing rules (WRITE.md) along with the root path, and the LLM then writes the file itself via `write` or `workspace_write_file`. You need BOTH READ.md (so you know which folders + categories exist) and WRITE.md (so you know how to file). Always read both before saving; ignoring them destabilises the memory system.\n\n" +
      "Call patterns:\n" +
      "- `save_memory({ target_slug: '<slug>' })` — get the full READ.md + WRITE.md + root path for that system.\n" +
      "- `save_memory({})` — list all memory systems you can write to. If only one exists, it acts the same as passing `target_slug`. If many, returns a short list (no contract files per entry) so you can pick.\n" +
      "- `save_memory({ skill: '<name>', lesson: '<one sentence>' })` — appends to that skill's NOTES.md immediately. This route DOES write.\n" +
      "- `save_memory({ lesson: '<one sentence>' })` — REFUSED if any writable memory system exists for you; the tool returns the writable-systems list so you can pick one. Only falls through to the legacy v1 engram/memory.md when no memory system is writable for you at all.",
    parameters: {
      type: "object",
      properties: {
        target_slug: {
          type: "string",
          description:
            "Optional. Memory system slug (e.g. 'engram', 'easy-support-kb'). When set, the tool checks `r` access in the system's access.json against your agent id and returns that system's full READ.md + WRITE.md inline plus root path. You then read both and write the file yourself via `write` / `workspace_write_file`.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this lesson belongs to (e.g. 'flowdown-compiler-node'). When set with `lesson`, the lesson is appended to that skill's NOTES.md immediately. Mutually exclusive with `target_slug`.",
        },
        lesson: {
          type: "string",
          description:
            "One clear sentence describing what to remember. Required for the skill-notes route and the engram-core fallback. Max 1200 chars. Ignored for memory-system routes (those use the LLM-written file body, not this param).",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the entry, e.g. [mistake], [preference], [decision], [fact], [workflow], [tool behaviour]. Only used for skill-notes and engram-core routes.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        // Sandbox guard: customer-facing sandboxed agents must never write
        // into operator engram or per-skill notes. Passthrough agents have
        // no force-loaded tools and can't `tools_load`, so they're already
        // unable to reach this code path -- but we don't gate them here
        // because there's no per-agent "isPassthrough" check that's as
        // cheap as isAgentSandboxed. The natural unreachability is enough.
        if (agentId && isAgentSandboxed(agentId)) {
          return err(
            "sandbox_blocked",
            "save_memory is not available to sandboxed agents. Memory writes are an operator-only action.",
          );
        }
        const targetSlug = typeof params.target_slug === "string" ? params.target_slug.trim() : "";
        const lessonRaw = typeof params.lesson === "string" ? params.lesson.trim() : "";
        const skillName = typeof params.skill === "string" ? params.skill.trim() : "";
        const kind = typeof params.kind === "string" ? params.kind : "note";
        const now = new Date();

        // ---- Route A: skill-notes (writes) ---------------------------------
        if (skillName) {
          if (targetSlug) {
            return err("conflicting_targets", "Pass `target_slug` OR `skill`, not both. Memory-system writes don't use the skill route.");
          }
          if (!lessonRaw) {
            return err("nothing_to_save", "Pass `lesson` (one sentence) when saving to a skill's NOTES.md.");
          }
          if (lessonRaw.length > 1200) {
            return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
          }
          const resolved = await resolveSkill(skillName, workspaceDir, agentId);
          if (!resolved) {
            return err(
              "skill_not_found",
              `skill '${skillName}' not resolvable. Use skills_search to find the exact name, or omit \`skill\` to save to engram/memory.md instead.`,
            );
          }
          const skillEntry = `- ${formatFriendlyDate(now)} [${kind}] ${lessonRaw}`;
          const notesPath = path.join(resolved.dir, "NOTES.md");
          await appendToSkillNotes(notesPath, skillEntry);
          if (sessionKey) clearFailures(sessionKey);
          console.log(`[memory-systems] save_memory agent=${agentId} skill=${skillName} bytes=${skillEntry.length}`);
          return {
            saved: true,
            target: "skill_notes",
            skill: skillName,
            source: resolved.source,
            path: notesPath,
            entry: skillEntry,
            message: `Saved to ${skillName}/NOTES.md (${resolved.source}). Future skills_load calls for '${skillName}' will surface this lesson under "Skill Notes".`,
          };
        }

        // ---- Route B: explicit memory system target (GUIDE, no write) -----
        if (targetSlug) {
          const row = getMemorySystem(targetSlug);
          if (!row) {
            const accessible = accessibleSystems(agentId);
            const accessibleList = accessible.length
              ? accessible.map((s) => `\`${s.slug}\``).join(", ")
              : "(none — ask the operator to grant access via the Memories UI)";
            return err(
              "system_not_found",
              `No memory system with slug "${targetSlug}". Writable to you: ${accessibleList}.`,
            );
          }
          // Permission model for the guide route: require READ, not write.
          // The tool no longer performs the save — the LLM does, via
          // `write` / `workspace_write_file` which has its own filesystem
          // permission check. Refusing the guide on no-write makes engram
          // (which doesn't sit in access.json for the memories it
          // consolidates) unable to re-fetch WRITE.md mid-pass. We still
          // surface the audience + access summary inside the rendered guide
          // so the caller knows what their effective rights are.
          const access = accessCheck(row, agentId);
          if (!access.r) {
            return err(
              "access_denied",
              `Agent "${agentId ?? "(unknown)"}" does not have read access to "${targetSlug}". Ask the operator to grant read via the Memories UI.`,
            );
          }
          console.log(`[memory-systems] save_memory agent=${agentId} guide_for=${row.slug} audience=${row.audience} write=${access.w}`);
          return renderSingleSystemGuide(row);
        }

        // ---- Route C: no target -> list writable systems (GUIDE, no write)
        // Triggered when neither skill nor target_slug is passed AND no
        // bare `lesson` is provided. (Bare lesson falls through to the
        // engram-core fallback below.)
        if (!lessonRaw) {
          const accessible = accessibleSystems(agentId);
          if (accessible.length === 0) {
            return err(
              "no_writable_systems",
              `No memory systems are writable by "${agentId ?? "(unknown)"}". Ask the operator to grant access via the Memories UI, or pass \`skill\` + \`lesson\` to save to a skill's NOTES.md instead.`,
            );
          }
          if (accessible.length === 1) {
            console.log(`[memory-systems] save_memory agent=${agentId} guide_for=${accessible[0].slug} (sole writable)`);
            return renderSingleSystemGuide(accessible[0]);
          }
          console.log(`[memory-systems] save_memory agent=${agentId} list_writable=${accessible.length}`);
          return renderSystemList(accessible);
        }

        // ---- Route D: bare-lesson handling.
        //
        // Pre-2026-05-20 this used to write straight into the workspace's
        // <root>/engram/memory.md Core — the v1 engram shape. With the new
        // memory-systems registry, every agent that owns a workspace has
        // a registered memory system (e.g. general → general-engram), so a
        // bare lesson should route THERE, not into the v1 file.
        //
        // Behaviour now:
        //   1. If the agent has writable memory systems, refuse the bare
        //      lesson and return the discovery list so the LLM can route
        //      the lesson into the right system.
        //   2. If the agent has no writable memory systems at all, fall
        //      through to the legacy engram-core write so we don't strand
        //      the lesson. Surface a hint about registering a memory.
        if (lessonRaw.length > 1200) {
          return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
        }

        const accessibleForLesson = accessibleSystems(agentId);
        if (accessibleForLesson.length > 0) {
          console.log(`[memory-systems] save_memory agent=${agentId} bare_lesson_refused writable=${accessibleForLesson.length}`);
          const list = renderSystemList(accessibleForLesson);
          const refusal = [
            "# Bare-lesson save refused",
            "",
            `You called \`save_memory({ lesson: "..." })\` without a \`target_slug\` or \`skill\`. Under the new memory-systems contract, that's the v1 engram-core fallback — it would land in this workspace's local \`engram/memory.md\`, bypassing the registered memory systems below that the engram sleep agent and \`context_search\` actually look at.`,
            "",
            `Pick one of the writable memory systems and re-call:`,
            "",
            "- `save_memory({ target_slug: \"<slug>\" })` — fetches READ.md + WRITE.md so you can file the lesson into the right place.",
            "- `save_memory({ skill: \"<name>\", lesson: \"...\" })` — if this is really a lesson about how to use a specific skill, not project memory.",
            "",
            "---",
            "",
            list,
          ].join("\n");
          return refusal;
        }

        if (!workspaceDir) {
          return err("no_workspace", "workspace not resolved; cannot determine engram/memory.md path");
        }
        const isoDate = now.toISOString().slice(0, 10);
        const coreEntry = `- ${isoDate} [${kind}] ${lessonRaw}`;
        const memoryPath = path.join(workspaceDir, "engram", "memory.md");
        await appendToCore(memoryPath, coreEntry);
        if (sessionKey) clearFailures(sessionKey);
        console.log(`[memory-systems] save_memory agent=${agentId} target=engram_core_legacy bytes=${coreEntry.length}`);
        return {
          saved: true,
          target: "engram_core_legacy",
          path: memoryPath,
          entry: coreEntry,
          message: `Saved to ${memoryPath} (legacy v1 engram fallback — no writable memory system is registered for you yet). Ask the operator to register one so future saves land in a Fold-indexed memory rather than this workspace-local file.`,
        };
      } catch (error) {
        return err("save_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Memory-system helpers
// ---------------------------------------------------------------------------

interface AccessFlags { r: boolean; w: boolean; s: boolean; }

/** Resolve r/w/s for `agentId` on `row` via access.json: named row, then `*` fallback. */
function accessCheck(row: MemorySystemRow, agentId?: string): AccessFlags {
  const fallback = row.access_json.agents["*"] ?? { r: false, w: false, s: false };
  if (!agentId) return fallback;
  const named = row.access_json.agents[agentId];
  return named ?? fallback;
}

/** Memory systems this agent has write access to. */
function accessibleSystems(agentId?: string): MemorySystemRow[] {
  return listMemorySystems().filter((row) => accessCheck(row, agentId).w);
}

/** Read WRITE.md for a system; fallback message if missing. */
function readWriteMd(systemRoot: string): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    return require("fs").readFileSync(writePath, "utf8") as string;
  } catch {
    return "_(WRITE.md missing from this system. Apply minimal filing: drop content into `memory/inbox/` with a dated filename like `YYYY-MM-DD-short-slug.md`. Consider creating WRITE.md to capture the filing rules going forward.)_";
  }
}

/** Read READ.md for a system; fallback message if missing. The guide includes
 *  both READ and WRITE because filing correctly needs the layout context
 *  (which categories exist, where events live) from READ alongside the
 *  filing rules in WRITE. */
function readReadMd(systemRoot: string): string {
  const readPath = path.join(systemRoot, "READ.md");
  try {
    return require("fs").readFileSync(readPath, "utf8") as string;
  } catch {
    return "_(READ.md missing from this system. Without it you can't see the layout — proceed cautiously and follow WRITE.md alone.)_";
  }
}

// ---------------------------------------------------------------------------
// Markdown guide renderers
// ---------------------------------------------------------------------------

const WARNING_LINE =
  "> ⚠️ **WARNING**: Saving without following the target system's WRITE.md rules can destabilise its structure, break categorisation, and pollute future recall. **YOU MUST READ WRITE.MD BEFORE SAVING THE MEMORY.**";

const PUBLIC_NOTE =
  "_**Public audience**: this system is readable by external users (customer-facing bots, support endpoints, etc.). Do not save credentials, internal hostnames, customer PII, unreleased product details, security info, or anything embarrassing if leaked. If unsure, pick an `internal` system instead._";

function renderSingleSystemGuide(row: MemorySystemRow): string {
  const lines: string[] = [];
  const title = row.purpose ? `\`${row.slug}\` — ${row.purpose.split("\n")[0].trim()}` : `\`${row.slug}\``;
  const settings = readSettings(row.system_root);
  const styleSkill = settings.memory_write_skill;
  lines.push(`# Memory System: ${title}`);
  lines.push("");
  lines.push(WARNING_LINE);
  lines.push("");
  lines.push(`- **Root**: \`${row.system_root}\``);
  lines.push(`- **Audience**: ${row.audience}`);
  if (row.categories.length > 0) {
    lines.push(`- **Categories**: ${row.categories.join(", ")}`);
  }
  if (styleSkill) {
    lines.push(`- **Write protocol skill**: \`${styleSkill}\` — load with \`skills_load\` for the canonical writer rules. WRITE.md below carries this system's local tweaks (if any).`);
  }
  lines.push(`- **Fold-indexed zone**: everything under \`${row.system_root}/memory/\` is indexed for semantic search. Anything outside \`memory/\` (\`system/\`, root-level files, \`suggestions/\`) is NOT indexed.`);
  if (row.audience === "public") {
    lines.push("");
    lines.push(PUBLIC_NOTE);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## READ.md (layout — where things live)");
  lines.push("");
  lines.push(readReadMd(row.system_root));
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push(
    styleSkill
      ? `## WRITE.md (system-specific overrides — the canonical rules live in the \`${styleSkill}\` skill)`
      : "## WRITE.md (filing rules — read in full before saving)",
  );
  lines.push("");
  lines.push(readWriteMd(row.system_root));
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## How to save");
  lines.push("");
  if (styleSkill) {
    lines.push(
      `1. If you haven't already, \`skills_load({ name: "${styleSkill}" })\` to get the canonical writer protocol. Then apply any local overrides in WRITE.md above.`,
    );
    lines.push(
      "2. Decide the destination path inside the system root. Most entries land in `memory/inbox/` (Fold-indexed, picked up by the engram sleep agent for consolidation); some systems route straight into `memory/concepts/<cat>/` or `memory/events/`. Everything under `memory/` is indexed; nothing else is.",
    );
    lines.push(
      "3. Use `write` or `workspace_write_file` to create the file. Pick a dated, kebab-case filename like `YYYY-MM-DD-short-slug.md` unless the skill or WRITE.md says otherwise.",
    );
    lines.push(
      "4. If your content doesn't fit any rule cleanly, surfaces a gap, or sits between two categories: **note the issue in the file body** AND edit WRITE.md to capture the clarification for future saves. Append a one-line entry to `system/changelog.md` if you change a contract file.",
    );
  } else {
    lines.push(
      "1. Decide the destination path inside the system root per WRITE.md. Most entries land in `memory/inbox/` (Fold-indexed, picked up by the engram sleep agent for consolidation); some systems route straight into `memory/concepts/<cat>/` or `memory/events/`. Everything under `memory/` is indexed; nothing else is.",
    );
    lines.push(
      "2. Use `write` or `workspace_write_file` to create the file. Pick a dated, kebab-case filename like `YYYY-MM-DD-short-slug.md` unless WRITE.md says otherwise.",
    );
    lines.push(
      "3. If your content doesn't fit any rule cleanly, surfaces a gap, or sits between two categories: **note the issue in the file body** AND edit `WRITE.md` to capture the clarification for future saves. Append a one-line entry to `system/changelog.md` if you change a contract file.",
    );
  }
  lines.push("");
  lines.push(
    "If this isn't the right system after all, call `save_memory({})` (no args) to see every system you can write to.",
  );
  return lines.join("\n");
}

function renderSystemList(rows: MemorySystemRow[]): string {
  const lines: string[] = [];
  lines.push(`# Writable Memory Systems (${rows.length})`);
  lines.push("");
  lines.push(WARNING_LINE);
  lines.push("");
  lines.push(
    "Each system has its own WRITE.md filing rules. Pick the system that fits your content, then call `save_memory({ target_slug: \"<slug>\" })` to get its full WRITE.md.",
  );
  lines.push("");
  rows.forEach((row, i) => {
    const audienceTag = row.audience === "public" ? "public ⚠️" : "internal";
    lines.push(`## ${i + 1}. \`${row.slug}\``);
    if (row.purpose) {
      lines.push(`> ${row.purpose.split("\n")[0].trim()}`);
    }
    lines.push("");
    lines.push(`- **Root**: \`${row.system_root}\``);
    lines.push(`- **Audience**: ${audienceTag}`);
    if (row.categories.length > 0) {
      lines.push(`- **Categories**: ${row.categories.join(", ")}`);
    }
    lines.push("");
  });
  lines.push("---");
  lines.push("");
  lines.push("## Next steps");
  lines.push("");
  lines.push("1. Pick the system that fits your content.");
  lines.push(
    "2. Call `save_memory({ target_slug: \"<slug>\" })` to fetch that system's WRITE.md.",
  );
  lines.push("3. Read WRITE.md, decide the destination path, write the file with `write` or `workspace_write_file`.");
  lines.push("");
  const hasPublic = rows.some((r) => r.audience === "public");
  if (hasPublic) {
    lines.push(PUBLIC_NOTE);
  }
  return lines.join("\n");
}
