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
import {
  getMemorySystem,
  listMemorySystems,
  type MemorySystemRow,
} from "../memory-systems.js";
import { emitMemorySystemsUpdated } from "../events/publishers.js";
import { isAgentSandboxed } from "../agent-sandbox.js";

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
      "The ONE way to write into memory. Never use `write` / `workspace_write_file` / `exec` to put files into a memory system — always go through this tool. Three routes:\n\n" +
      "(1) Memory-system inbox: pass `target_slug` (e.g. 'engram', 'easy-support-kb') with `content` (full body) or `lesson` (one-liner). The tool checks your write access, applies the target's WRITE.md filing rules, picks the inbox filename, writes it, and returns where it landed. If you don't pass a target, it surfaces the accessible memory systems so you can pick.\n\n" +
      "(2) Skill notes: pass `skill: '<name>'` with `lesson` (one-liner). Appends to the skill's NOTES.md; future skills_load returns the lesson under 'Skill Notes'.\n\n" +
      "(3) Local engram core (fallback): pass `lesson` alone. Appends to this workspace's engram/memory.md Core. Use only when nothing else fits.\n\n" +
      "If you pass `target_slug` with NO content/lesson, the tool returns the target's WRITE.md brief + access summary so you can plan without committing.",
    parameters: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description:
            "Full body to save. Use this when writing to a memory system inbox (`target_slug` set) — longer notes, multi-paragraph captures, formatted content. Mutually exclusive with `lesson` in practice; if both are passed, content wins.",
        },
        lesson: {
          type: "string",
          description:
            "One clear sentence describing what to remember. Start with the context (what tool/skill/task), then the correction or insight. Used for the skill-notes route and the engram-core fallback. Max 1200 chars. For longer captures, use `content` with `target_slug` instead.",
        },
        target_slug: {
          type: "string",
          description:
            "Optional. Memory system slug (e.g. 'engram', 'easy-support-kb'). When set, the save lands in that system's <root>/inbox/ following its WRITE.md filing rules. The tool checks `w` access in the system's access.json against your agent id before writing. If you don't pass this and don't pass `skill`, the tool returns the accessible memory systems for you to pick from.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this lesson belongs to (e.g. 'flowdown-compiler-node'). When set, the lesson is appended to that skill's NOTES.md. Mutually exclusive with `target_slug`.",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the entry, e.g. [mistake], [preference], [decision], [fact], [workflow], [tool behaviour].",
        },
        acknowledge_public: {
          type: "boolean",
          description:
            "Required if `target_slug` resolves to a PUBLIC memory system. Confirms you've read the public-write warning and the content is safe to publish externally. Without this flag, the tool refuses public writes.",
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
        const content = typeof params.content === "string" ? params.content : "";
        const lessonRaw = typeof params.lesson === "string" ? params.lesson.trim() : "";
        const skillName = typeof params.skill === "string" ? params.skill.trim() : "";
        const kind = typeof params.kind === "string" ? params.kind : "note";
        const ackPublic = params.acknowledge_public === true;
        const now = new Date();

        // ---- Route 1: explicit memory system target -------------------------
        if (targetSlug) {
          if (skillName) {
            return err("conflicting_targets", "Pass `target_slug` OR `skill`, not both. Memory-system writes don't use the skill route.");
          }
          const row = getMemorySystem(targetSlug);
          if (!row) {
            const accessible = accessibleSystems(agentId);
            return err("system_not_found", `No memory system with slug "${targetSlug}". Accessible to you: ${accessible.map((s) => s.slug).join(", ") || "(none)"}.`);
          }
          const access = accessCheck(row, agentId);
          if (!access.w) {
            return err("access_denied", `Agent "${agentId ?? "(unknown)"}" does not have write access to "${targetSlug}". access.json: ${JSON.stringify({ audience: row.audience, agents: row.access_json.agents[agentId ?? "*"] ?? row.access_json.agents["*"] })}. Ask the operator to add you via the Memories UI.`);
          }
          // Plan-only mode: target set but no content. Surface WRITE.md so the
          // agent knows the rules before committing.
          if (!content && !lessonRaw) {
            return ok({
              mode: "plan",
              slug: row.slug,
              system_root: row.system_root,
              audience: row.audience,
              write_md_brief: briefOfWriteMd(row.system_root),
              categories: row.categories,
              access: access,
              message: `Plan for "${row.slug}". Call save_memory again with \`content\` (or \`lesson\` for a one-liner) to commit. The content will land in <root>/inbox/ per WRITE.md.`,
            });
          }
          // Public guard
          if (row.audience === "public" && !ackPublic) {
            return err(
              "public_warning",
              `"${row.slug}" is a PUBLIC memory system — anything you save here can be read by customers, bots, search engines, and attackers. Do NOT save credentials, internal hostnames, customer PII, unreleased product details, security info, internal pricing, or anything embarrassing if leaked. If safe, call save_memory again with \`acknowledge_public: true\`. If unsure, file in an internal system instead.`,
            );
          }
          // Commit: write to <root>/inbox/<YYYY-MM-DD>-<slug>.md
          const body = content || (lessonRaw ? `- ${formatFriendlyDate(now)} [${kind}] ${lessonRaw}\n` : "");
          if (!body) return err("empty_body", "Nothing to save: pass `content` (full body) or `lesson` (one-liner).");

          const inboxDir = path.join(row.system_root, "inbox");
          await fs.mkdir(inboxDir, { recursive: true });
          const dateSlug = now.toISOString().slice(0, 10);
          const titleSlug = inferTitleSlug(content || lessonRaw, 40);
          const inboxFile = path.join(inboxDir, `${dateSlug}-${titleSlug}.md`);
          await writeUniqueInboxFile(inboxFile, body);

          console.log(`[memory-systems] save_memory agent=${agentId} slug=${row.slug} target=inbox file=${path.basename(inboxFile)} bytes=${body.length}`);
          emitMemorySystemsUpdated(row.slug, { action: "inbox_write", file: path.basename(inboxFile) });
          if (sessionKey) clearFailures(sessionKey);
          // Guide response: surface the full filing rules + paths so the
          // LLM can decide whether to edit WRITE.md (e.g. when this content
          // didn't fit any category cleanly, or surfaced a rule gap). The
          // write already happened — these fields are for follow-up
          // reasoning, not gatekeeping.
          return ok({
            saved: true,
            target: "memory_system_inbox",
            slug: row.slug,
            system_root: row.system_root,
            workspace_path: row.workspace_path,
            inbox_path: inboxDir,
            file_path: inboxFile,
            audience: row.audience,
            categories: row.categories,
            access: access,
            write_md: readWriteMd(row.system_root),
            read_md: readReadMd(row.system_root),
            message: `Saved to ${row.slug}/inbox/${path.basename(inboxFile)}. **Note**: this is in the inbox — it won't surface in context_search recall until the engram sleep pass consolidates it into memory/concepts/. So if you tell the operator "remembered" right now, be precise: it's captured, but a fresh-session recall won't find it until engram has run (usually within an hour or once the inbox hits the threshold, whichever first). For a confident "I'll know this next time" claim, ask the operator if they want a sleep pass triggered now via memory_system_sleep_trigger. If this entry surfaced a gap in WRITE.md's filing rules (a missing category, ambiguous classification, voice mismatch), edit ${path.join(row.system_root, "WRITE.md")} to capture the clarification.`,
          });
        }

        // ---- Discovery mode: content or lesson without target/skill ---------
        // If the caller has content/lesson but no destination chosen, surface
        // the candidate list so they can pick.
        if ((content || lessonRaw) && !skillName) {
          const accessible = accessibleSystems(agentId);
          if (accessible.length === 1) {
            // Only one writable system — auto-route, but tell them about it
            const only = accessible[0];
            return ok({
              mode: "auto_route_suggested",
              suggested_slug: only.slug,
              accessible_systems: accessible.map(systemBrief),
              message: `Only one writable memory system: "${only.slug}". Call save_memory again with target_slug="${only.slug}" to commit (and \`acknowledge_public: true\` if it's public).`,
            });
          }
          if (accessible.length > 1) {
            return ok({
              mode: "pick_target",
              accessible_systems: accessible.map(systemBrief),
              message: `Multiple writable memory systems available. Pick one and call save_memory again with target_slug. Public ones need \`acknowledge_public: true\`.`,
            });
          }
          // None — fall through to engram-core fallback below
        }

        // ---- Route 2: legacy skill-notes route (one-liner) ------------------
        if (!lessonRaw && !content) return err("nothing_to_save", "Pass `content` (with target_slug) or `lesson` (with skill, or alone for engram core).");
        const lesson = lessonRaw || (content.length <= 1200 ? content : "");
        if (!lesson) return err("invalid_lesson", "Content too long for legacy lesson route — pass target_slug for memory-system writes.");
        if (lesson.length > 1200) return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");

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
          await appendToSkillNotes(notesPath, skillEntry);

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

interface SystemBriefShape {
  slug: string;
  purpose: string | null;
  audience: "internal" | "public";
  categories: string[];
  inbox_path: string;
}

function systemBrief(row: MemorySystemRow): SystemBriefShape {
  return {
    slug: row.slug,
    purpose: row.purpose,
    audience: row.audience,
    categories: row.categories,
    inbox_path: path.join(row.system_root, "inbox"),
  };
}

/** Memory systems this agent has write access to. */
function accessibleSystems(agentId?: string): MemorySystemRow[] {
  return listMemorySystems().filter((row) => accessCheck(row, agentId).w);
}

/** Return the full body of WRITE.md so the LLM can read every filing rule
 *  before deciding whether to amend it. Use this when the LLM might need
 *  to evolve the rules (after a save that surfaced a gap). */
function readWriteMd(systemRoot: string): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    return require("fs").readFileSync(writePath, "utf8") as string;
  } catch {
    return "(WRITE.md missing — apply minimal sensible filing: drop into inbox/ with a dated filename)";
  }
}

/** Same as readWriteMd but for READ.md (consumer contract; voice, structure
 *  map, category descriptions). Useful when the LLM is rephrasing content to
 *  match the target's voice. */
function readReadMd(systemRoot: string): string {
  const readPath = path.join(systemRoot, "READ.md");
  try {
    return require("fs").readFileSync(readPath, "utf8") as string;
  } catch {
    return "(READ.md missing)";
  }
}

/** Return the first ~600 chars of WRITE.md (skip leading frontmatter heading if any).
 *  Used to surface filing rules to the agent without dumping the whole document. */
function briefOfWriteMd(systemRoot: string): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    // synchronous because we're inside the execute() async chain and want it inline
    const raw = require("fs").readFileSync(writePath, "utf8") as string;
    return raw.length > 600 ? raw.slice(0, 600) + "\n... [truncated; read WRITE.md for full rules]" : raw;
  } catch {
    return "(WRITE.md missing — apply minimal sensible filing: drop into inbox/ with a dated filename)";
  }
}

/** Slugify a title for the inbox filename. Strips markdown, keeps kebab-case, max maxLen chars. */
function inferTitleSlug(text: string, maxLen: number): string {
  const stripped = text
    .replace(/^#+\s*/gm, "")  // strip markdown headings
    .replace(/[*_`>\-\[\]()]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  const slug = stripped
    .slice(0, 120)
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen);
  return slug || "note";
}

/** Write to inbox; if filename already exists, append a numeric suffix. */
async function writeUniqueInboxFile(target: string, body: string): Promise<void> {
  let final = target;
  let i = 1;
  while (true) {
    try {
      await fs.access(final);
      // exists — try next suffix
      const ext = path.extname(target);
      const base = target.slice(0, target.length - ext.length);
      final = `${base}-${i++}${ext || ".md"}`;
    } catch {
      // doesn't exist — use this
      break;
    }
  }
  const finalBody = body.endsWith("\n") ? body : body + "\n";
  await fs.writeFile(final, finalBody, "utf-8");
}
