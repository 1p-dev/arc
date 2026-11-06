/**
 * save_memory -- routing + permission guide for the LLM's memory writes.
 *
 * Two response modes:
 *
 * 1. Memory-system route (target_slug set, or no target with content/empty):
 *    The tool does NOT write. It returns a markdown guide:
 *      - target_slug set OR exactly one writable system: full READ.md and
 *        WRITE.md inline + system root path + audience + purpose. An unchanged repeat in the
 *        same conversation returns a short reuse notice instead of the guide.
 *      - Multiple writable systems: a project-first list (slug, write scope,
 *        root, audience, purpose), no WRITE.md contents -- the LLM picks one,
 *        then calls again with target_slug.
 *    The LLM uses READ.md to confirm the Space fits, then follows WRITE.md and
 *    normally writes a dated inbox note via the guarded
 *    `workspace_write_file` or `workspace_edit_file` tools. A warning
 *    surfaces in every response.
 *
 * 2. Direct-write route (skill notes):
 *    `skill` + `lesson` -> append to that skill's NOTES.md. The only route
 *    where save_memory has side effects. Every write responds with the
 *    current NOTES.md text per applicable home (`current_notes`) so the agent
 *    can spot stale or duplicated entries, and `skill` + `notes` replaces the
 *    resolved home's NOTES.md wholesale with the supplied text (bulk edit;
 *    empty string clears it). Notes follow the resolved skill by
 *    default and may be directed with `scope`:
 *      - "project": next to a project-owned skill's SKILL.md.
 *      - "shared": ~/.1p/custom-skills/<skill>/NOTES.md --
 *        instance-shared, every agent's loads surface it.
 *      - "agent": <workspace>/skills/<skill>/NOTES.md -- private to the
 *        calling agent's workspace.
 *    Lower-scope note folders are created on demand and hold only NOTES.md;
 *    project notes live inside the existing project skill bundle. Notes are
 *    never written next to deploy-managed global/role/skill-data directories.
 *    `lesson` alone (no skill, no target) is refused — the v1
 *    engram/memory.md fallback is gone.
 */

import { existsSync, lstatSync, realpathSync, statSync } from "fs";
import { createHash } from "node:crypto";
import * as path from "path";
import { relativeWithin } from "../../canon/paths.js";
import {
  memorySystemScopePolicy,
  resolveMemorySystemScopePolicies,
} from "../../knowledge/memory-system-access-store.js";
import { resolveMemorySystemAccess } from "../../knowledge/memory-system-access.js";
import { writeContractRequiresEngramCleanup } from "../../knowledge/memory-system-scaffold.js";
import {
  getMemorySystem,
  listMemorySystems,
  memorySystemInboxPath,
  type MemorySystemRow,
} from "../../knowledge/memory-systems.js";
import {
  appendProjectSkillNote,
  appendProjectSkillOverlayNote,
  readProjectSkillNotesAt,
  replaceProjectSkillNotes,
  replaceProjectSkillOverlayNotes,
} from "../../projects/skills-store.js";
import { getSessionProjectId } from "../../projects/store.js";
import { WorkspaceCallerContext } from "../../workspaces/access.js";
import { workspaceFindByLocalPath } from "../../workspaces/manager.js";
import { isAgentJailed } from "../policy/local-resource-principal.js";
import {
  appendSkillNote,
  readSkillNoteSources,
  replaceSkillNotes,
  sharedSkillNotesDir,
  userSkillNotesDir,
  type SkillNoteSources,
} from "../skills/notes.js";
import { isSkillName, resolveSkillWithContext } from "../skills/resolution.js";
import { clearFailures } from "./turn-failures.js";

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

type SkillNotesLimitResult = {
  written: false;
  reason: "skill_notes_limit_exceeded";
  path?: string;
  currentBytes: number;
  proposedBytes: number;
  limitBytes: number;
};

function isSkillNotesLimitResult(value: unknown): value is SkillNotesLimitResult {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Partial<SkillNotesLimitResult>;
  return (
    candidate.written === false &&
    candidate.reason === "skill_notes_limit_exceeded" &&
    typeof candidate.currentBytes === "number" &&
    typeof candidate.proposedBytes === "number" &&
    typeof candidate.limitBytes === "number"
  );
}

function skillNotesResultPath(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const candidate = value as { path?: unknown };
  return typeof candidate.path === "string" ? candidate.path : undefined;
}

type MemoryWorkspaceTarget = {
  workspaceId: string;
  basePath?: string;
  inboxPath: string;
  libraryPath?: string;
  pathTemplate: string;
};

class MemoryWorkspaceTargetError extends Error {
  constructor(
    readonly code:
      | "memory_workspace_not_registered"
      | "memory_workspace_path_mismatch"
      | "memory_workspace_path_unsafe"
      | "memory_inbox_missing",
    message: string,
  ) {
    super(message);
    this.name = "MemoryWorkspaceTargetError";
  }
}

type MemoryWorkspaceResolution = {
  row: MemorySystemRow;
  target?: MemoryWorkspaceTarget;
  error?: { code: MemoryWorkspaceTargetError["code"]; message: string };
};

type MemoryGuideCacheEntry = {
  fingerprint: string;
};

interface MemoryGuideCache {
  entries: Map<string, MemoryGuideCacheEntry>;
}

const MEMORY_GUIDE_CACHE_MAX_ENTRIES = 1_000;
const memoryGuideCache: MemoryGuideCache = ((globalThis as any).__saveMemoryGuideCache ??= {
  entries: new Map(),
});

function pruneMemoryGuideCache(): void {
  while (memoryGuideCache.entries.size > MEMORY_GUIDE_CACHE_MAX_ENTRIES) {
    const oldest = memoryGuideCache.entries.keys().next().value;
    if (!oldest) {
      break;
    }
    memoryGuideCache.entries.delete(oldest);
  }
}

/**
 * Through the canon API: `workspaces.localPath` and `memory_systems.system_root`
 * are two INDEPENDENTLY persisted roots for one tree, written by different code
 * paths and so possibly under different spellings of the config home. Raw, a
 * Space "escaped" its own workspace. The remainder is used afterwards (it
 * becomes the Space's basePath and its inbox/library paths), so it comes from
 * this one call rather than a second `path.relative`.
 */
function relativePathInside(root: string, target: string): string | null {
  return relativeWithin(root, target);
}

function assertDirectoryHasNoLinkedComponents(params: {
  row: MemorySystemRow;
  baseRoot: string;
  directory: string;
  label: string;
  missingCode: MemoryWorkspaceTargetError["code"];
}): string {
  const relative = relativePathInside(params.baseRoot, params.directory);
  if (relative === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${params.row.slug}" has ${params.label} outside its registered boundary. Ask the operator to repair its paths before saving.`,
    );
  }
  try {
    let current = path.resolve(params.baseRoot);
    for (const segment of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      if (lstatSync(current).isSymbolicLink()) {
        throw new MemoryWorkspaceTargetError(
          "memory_workspace_path_unsafe",
          `Memory Space "${params.row.slug}" has a linked ${params.label} path. Saving is disabled until the operator repairs that path.`,
        );
      }
    }
    const stat = lstatSync(params.directory);
    if (stat.isSymbolicLink()) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_unsafe",
        `Memory Space "${params.row.slug}" has a linked ${params.label} path. Saving is disabled until the operator repairs that path.`,
      );
    }
    if (!stat.isDirectory()) {
      throw new Error("not_directory");
    }
    return realpathSync(params.directory);
  } catch (error) {
    if (error instanceof MemoryWorkspaceTargetError) {
      throw error;
    }
    throw new MemoryWorkspaceTargetError(
      params.missingCode,
      `Memory Space "${params.row.slug}" has no usable ${params.label}. Ask the operator to repair its Memory Space paths before saving.`,
    );
  }
}

/**
 * Resolve a Memory Space through its stored container path. Names and slugs
 * are deliberately not accepted here: guarded Workspace tools require the
 * exact registered Workspace UUID, and the Memory root must remain inside it.
 */
async function resolveMemoryWorkspaceTarget(row: MemorySystemRow): Promise<MemoryWorkspaceTarget> {
  const workspace = await workspaceFindByLocalPath(row.workspace_path);
  if (!workspace) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_not_registered",
      `Memory Space "${row.slug}" has no registered Workspace for its configured container path. Ask the operator to repair the Memory Space registration before saving.`,
    );
  }

  const workspaceRoot = path.resolve(workspace.localPath);
  const memoryRoot = path.resolve(row.system_root);
  const relativeRoot = relativePathInside(workspaceRoot, memoryRoot);
  if (relativeRoot === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${row.slug}" is outside its registered Workspace. Ask the operator to repair the Memory Space paths before saving.`,
    );
  }

  let realWorkspaceRoot: string;
  try {
    realWorkspaceRoot = realpathSync(workspaceRoot);
    if (!statSync(realWorkspaceRoot).isDirectory()) {
      throw new Error("not_directory");
    }
  } catch {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_not_registered",
      `Memory Space "${row.slug}" has no usable registered Workspace root. Ask the operator to repair its registration before saving.`,
    );
  }
  const realMemoryRoot = relativeRoot
    ? assertDirectoryHasNoLinkedComponents({
        row,
        baseRoot: workspaceRoot,
        directory: memoryRoot,
        label: "Memory Space root",
        missingCode: "memory_workspace_path_mismatch",
      })
    : realWorkspaceRoot;
  if (relativePathInside(realWorkspaceRoot, realMemoryRoot) === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_unsafe",
      `Memory Space "${row.slug}" physically escapes its registered Workspace. Saving is disabled until the operator repairs that path.`,
    );
  }

  const basePath = relativeRoot ? relativeRoot.split(path.sep).join("/") : undefined;
  const inboxRoot = memorySystemInboxPath(row);
  const inboxRelative = relativePathInside(memoryRoot, inboxRoot);
  if (!inboxRelative) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${row.slug}" has an inbox outside its registered root. Ask the operator to repair the Memory Space paths before saving.`,
    );
  }
  const realInboxRoot = assertDirectoryHasNoLinkedComponents({
    row,
    baseRoot: memoryRoot,
    directory: inboxRoot,
    label: "inbox directory",
    missingCode: "memory_inbox_missing",
  });
  if (relativePathInside(realMemoryRoot, realInboxRoot) === null) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_unsafe",
      `Memory Space "${row.slug}" has an inbox which physically escapes its registered root. Saving is disabled until the operator repairs that path.`,
    );
  }
  const inboxPath = inboxRelative.split(path.sep).join("/");
  const libraryRoot = path.join(path.dirname(inboxRoot), "library");
  let libraryPath: string | undefined;
  if (existsSync(libraryRoot)) {
    const libraryRelative = relativePathInside(memoryRoot, libraryRoot);
    if (!libraryRelative) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_mismatch",
        `Memory Space "${row.slug}" has a library outside its registered root. Ask the operator to repair its paths before saving.`,
      );
    }
    const realLibraryRoot = assertDirectoryHasNoLinkedComponents({
      row,
      baseRoot: memoryRoot,
      directory: libraryRoot,
      label: "library directory",
      missingCode: "memory_workspace_path_unsafe",
    });
    if (relativePathInside(realMemoryRoot, realLibraryRoot) === null) {
      throw new MemoryWorkspaceTargetError(
        "memory_workspace_path_unsafe",
        `Memory Space "${row.slug}" has a library which physically escapes its registered root. Saving is disabled until the operator repairs that path.`,
      );
    }
    libraryPath = libraryRelative.split(path.sep).join("/");
  }
  return {
    workspaceId: workspace.id,
    ...(basePath ? { basePath } : {}),
    inboxPath,
    ...(libraryPath ? { libraryPath } : {}),
    pathTemplate: `${inboxPath}/YYYY-MM-DD-short-slug.md`,
  };
}

async function resolveMemoryWorkspaceTargets(rows: MemorySystemRow[]): Promise<MemoryWorkspaceResolution[]> {
  return Promise.all(
    rows.map(async (row) => {
      try {
        return { row, target: await resolveMemoryWorkspaceTarget(row) };
      } catch (error) {
        if (error instanceof MemoryWorkspaceTargetError) {
          return { row, error: { code: error.code, message: error.message } };
        }
        return {
          row,
          error: {
            code: "memory_workspace_path_unsafe" as const,
            message: `Memory Space "${row.slug}" has no safe guarded write target. Ask the operator to inspect its registration.`,
          },
        };
      }
    }),
  );
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function ordinal(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) {
    return "th";
  }
  switch (n % 10) {
    case 1:
      return "st";
    case 2:
      return "nd";
    case 3:
      return "rd";
    default:
      return "th";
  }
}

/** Format a date as e.g. "May 5th 2026" -- 3-letter month, ordinal day, year. */
function formatFriendlyDate(d: Date): string {
  const day = d.getDate();
  return `${MONTHS_SHORT[d.getMonth()]} ${day}${ordinal(day)} ${d.getFullYear()}`;
}

/**
 * Bound the notes reveal so one bloated NOTES.md can't flood the model
 * context. A truncated reveal must never feed a bulk edit: a `notes`
 * replacement written from a partial view would silently delete the hidden
 * tail, so the marker says to read the file first.
 */
const REVEAL_MAX_CHARS = 16_000;
function truncateReveal(text: string): string {
  if (text.length <= REVEAL_MAX_CHARS) {
    return text;
  }
  return `${text.slice(0, REVEAL_MAX_CHARS)}\n… (truncated — ${text.length - REVEAL_MAX_CHARS} more chars. Do NOT bulk-edit from this view: read the full NOTES.md at its path first, or the hidden tail is deleted.)`;
}

export function createSaveMemoryTool(workspaceDir?: string, context: WorkspaceCallerContext = {}) {
  const { agentId, sessionKey } = context;
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Save a learning. Call this directly when a save trigger fires; no memory search or memory skill load is required first. A skill note has to pass both halves of the test: it relates to that skill, AND it is needed on every load of it. Relating to the skill is only half -- a note is prompt text every future load pays for, so anything not needed every time is a Memory Space save, found by search when it matters. Job facts, outputs, paths, IDs, dates and status stay in the task or session record. Each NOTES.md is capped at 4 KiB persisted UTF-8 -- a budget for the few rules that must be resident, not space to fill; consolidate rather than splitting material across notes, scopes or skills. Two destinations:\n" +
      "- `{ skill, lesson }`: appends one future-facing correction or addition to that skill's NOTES.md. Project-owned skills always use their project bundle; other skills default to shared notes and may use agent scope, or scope: \"project\" on a project chat for a project-specific lesson about a shared skill (a note overlay -- the skill stays shared). The response includes the file's current text so you can spot stale or duplicated entries.\n" +
      "- `{ skill, notes }`: bulk edit — replaces that skill's NOTES.md for the resolved scope with exactly this text. Send the entries to keep (edited as needed); anything omitted is deleted, and an empty string clears the file.\n" +
      "- `{ target_slug }`: returns that memory system's READ.md + WRITE.md + guarded Workspace target. Create ordinary durable notes only in its inbox and retain intact source/reference files only in its library.\n" +
      "- `{}`: list writable memory systems. If only one exists, its full guide is returned; reuse it.\n\n" +
      "`{ lesson }` alone is refused — pick `skill` or `target_slug`.",
    parameters: {
      type: "object",
      properties: {
        target_slug: {
          type: "string",
          description:
            "Optional. Memory system slug (for example 'engram' or 'player-one-support-kb'). The tool requires effective primary, project, global or retained legacy write access, then returns READ.md, WRITE.md and the root path.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this future-facing guidance belongs to (e.g. 'flowdown-compiler-node'). When set with `lesson`, the guidance is appended to that skill's NOTES.md immediately. Mutually exclusive with `target_slug`.",
        },
        lesson: {
          type: "string",
          description:
            "One clear, future-facing correction or addition that could belong in the skill body, and that is needed on every load of it. Distil incidents into reusable guidance. If it relates to the skill but is not needed every time, it is a Memory Space save instead. Usage history stays in the task or session record. Required for the skill-notes route (`skill` + `lesson`). Max 1200 chars, and the resulting NOTES.md must fit the 4 KiB persisted UTF-8 file limit. Ignored for memory-system routes (those use the LLM-written file body, not this param).",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the entry, e.g. [mistake], [constraint], [edge case], [workflow], [tool behaviour]. Only used for the skill-notes route.",
        },
        notes: {
          type: "string",
          description:
            "Skill notes only, with `skill`. Bulk edit: replaces the skill's NOTES.md for the resolved scope with exactly this text. Start from the complete `current_notes` a previous save returned, keep only concise reusable rules that are still true, and merge or drop the rest. The replacement plus its stored final newline must fit the 4 KiB persisted UTF-8 file limit. An empty string clears the file. Mutually exclusive with `lesson`.",
        },
        scope: {
          type: "string",
          enum: ["shared", "agent", "project"],
          description:
            'Skill notes only. Omit normally: project-owned skills use project scope; others use shared. Use agent only for a private note. On a chat with an active project, scope: "project" also works for a SHARED skill: it writes a project note overlay (the skill stays shared, the note stays the project\'s). Copy a skill into the project only when the project needs different behaviour, not different notes.',
        },
        refresh: {
          type: "boolean",
          description: "Memory systems only. Set true when the earlier full guide is no longer in context.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        // save_memory is available to every agent except passthrough.
        // Effective primary/project/global/legacy access is the boundary here,
        // not a blanket sandbox refusal. Reality check for JAILED agents
        // though: the memory-system route only returns a READ/WRITE guide, and
        // the jail floor has no guarded Workspace write tools to act on
        // it -- so a sandboxed agent cannot complete a memory-system save.
        // Its real channels are suggestion_record (to its owner) and READS
        // via sandbox_memory_search / sandbox_search_get_file. The skill-
        // notes route is explicitly refused below.
        const targetSlug = typeof params.target_slug === "string" ? params.target_slug.trim() : "";
        const lessonRaw = typeof params.lesson === "string" ? params.lesson.trim() : "";
        const skillName = typeof params.skill === "string" ? params.skill.trim() : "";
        const kind = typeof params.kind === "string" ? params.kind : "note";
        const scopeRaw = typeof params.scope === "string" ? params.scope.trim() : "";
        const refreshGuide = params.refresh === true;
        const now = new Date();
        const projectId = context.projectId?.trim() || (sessionKey ? getSessionProjectId(sessionKey) : undefined);
        let memoryPolicies: ReturnType<typeof resolveMemorySystemScopePolicies> | undefined;
        try {
          memoryPolicies = resolveMemorySystemScopePolicies(projectId);
        } catch {
          // Primary ownership and legacy direct grants remain resolvable if
          // project/global policy storage is temporarily unavailable.
          memoryPolicies = undefined;
        }

        // ---- Route A: skill-notes (writes) ---------------------------------
        if (skillName) {
          // Jailed agents must NOT write skill NOTES.md. The shared home is
          // instance-wide, so an append there would inject agent-controlled
          // text into skills other agents load; and per operator decision
          // (2026-07-02) the workspace scope stays closed for them too.
          // Sandboxed agents record via suggestion_record (to their owner) or
          // the access-gated memory-system route (target_slug) instead. (The
          // memory-system route below stays open -- it is gated per-system by
          // access.json.)
          if (agentId && isAgentJailed(agentId)) {
            return err(
              "sandbox_forbidden",
              "Sandboxed agents can't write skill notes. Use suggestion_record to tell your owner, or save_memory with target_slug for a memory system you have write access to.",
            );
          }
          if (targetSlug) {
            return err(
              "conflicting_targets",
              "Pass `target_slug` OR `skill`, not both. Memory-system writes don't use the skill route.",
            );
          }
          // The notes are written under the skill's own folder, which the name
          // is joined onto: a name is one folder name, never a path.
          if (!isSkillName(skillName)) {
            return err(
              "invalid_skill_name",
              `skill must be a skill's name, such as 'website-builder', not a path ('${skillName}').`,
            );
          }
          const notesEdit = typeof params.notes === "string" ? params.notes : undefined;
          if (notesEdit !== undefined && lessonRaw) {
            return err(
              "conflicting_params",
              "Pass `lesson` (append one entry) OR `notes` (replace the whole NOTES.md), not both.",
            );
          }
          if (notesEdit === undefined) {
            if (!lessonRaw) {
              return err(
                "nothing_to_save",
                "Pass `lesson` (one sentence) to append to a skill's NOTES.md, or `notes` (full replacement text) to bulk-edit it.",
              );
            }
            if (lessonRaw.length > 1200) {
              return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
            }
          } else if (notesEdit.length > 32_000 || notesEdit.includes("\0")) {
            return err(
              "invalid_notes",
              "notes replacement is above the 32000-character request ceiling or contains a NUL byte. Distil it to the 4 KiB persisted NOTES.md limit and retry.",
            );
          }
          if (scopeRaw && !["shared", "agent", "project"].includes(scopeRaw)) {
            return err("invalid_scope", `scope must be "shared", "agent" or "project" (got "${scopeRaw}").`);
          }
          let resolved: Awaited<ReturnType<typeof resolveSkillWithContext>>;
          try {
            resolved = await resolveSkillWithContext(
              skillName,
              { workspaceDir, agentId, sessionKey },
              { failClosedOnProjectError: true },
            );
          } catch {
            return err(
              "project_skill_resolution_failed",
              `Could not safely verify whether '${skillName}' belongs to this project. No note was written. Repair or reload the project skill, then try again.`,
            );
          }
          if (!resolved) {
            return err(
              "skill_not_found",
              `skill '${skillName}' not resolvable. Use skills_search to find the exact name, or drop \`skill\` and use \`target_slug\` to file this in a memory system instead.`,
            );
          }
          const scope = scopeRaw || (resolved.projectId ? "project" : "shared");
          if (resolved.projectId && scope !== "project") {
            return err(
              "project_skill_scope_required",
              `skill '${skillName}' belongs to this project, so its notes must stay in the project bundle. Omit scope or use scope: "project".`,
            );
          }
          if (scope === "agent" && !workspaceDir) {
            return err(
              "no_workspace",
              'This agent has no workspace, so `scope: "agent"` has nowhere to write. Use the default scope instead.',
            );
          }
          // Project scope for a skill whose BODY lives outside the project:
          // the note OVERLAY. A notes-only dir is created in the project on
          // demand; the shared body never forks. Requires an active project.
          const overlayProjectId = scope === "project" && !resolved.projectId ? projectId : undefined;
          if (scope === "project" && !resolved.projectId && !projectId) {
            return err(
              "project_skill_required",
              `scope: "project" needs an active project on this chat. Omit scope to use shared notes, or use scope: "agent" for a private lesson.`,
            );
          }
          const workspaceSkillDir = resolved.source === "workspace" ? resolved.dir : undefined;
          const destDir =
            scope === "project"
              ? resolved.dir // unused for overlays: their writes go through the store API
              : scope === "agent"
                ? userSkillNotesDir(skillName, workspaceDir as string, workspaceSkillDir)
                : sharedSkillNotesDir(skillName);
          const scopeLabel = overlayProjectId
            ? "this project's notes for the shared skill"
            : scope === "project"
              ? "the project skill"
              : scope === "agent"
                ? "your workspace folder"
                : "the shared skills folder";
          // Re-read AFTER the write so the reveal is the file the write left
          // behind, not the pre-write snapshot the dedup used.
          const revealNotes = async (): Promise<Record<string, string>> => {
            const sources: SkillNoteSources = await readSkillNoteSources(
              skillName,
              scope === "project" && !overlayProjectId
                ? { projectSkillDir: destDir }
                : { workspaceDir, workspaceSkillDir },
            );
            const reveal: Record<string, string> = {};
            if (overlayProjectId) {
              const overlay = await readProjectSkillNotesAt({
                projectId: overlayProjectId,
                library: "skills",
                name: skillName,
              });
              if (overlay.content !== null) {
                reveal.project = truncateReveal(overlay.content);
              }
            }
            if (sources.project !== null) {
              reveal.project = truncateReveal(sources.project);
            }
            if (sources.user !== null) {
              reveal.agent = truncateReveal(sources.user);
            }
            if (sources.shared !== null) {
              reveal.shared = truncateReveal(sources.shared);
            }
            return reveal;
          };
          const bulkEditHint = `To clean up, call save_memory({ skill: "${skillName}", notes: "<full distilled text>" }) — it rewrites the ${scope} NOTES.md with exactly that text. Keep the persisted result at or below 4,096 UTF-8 bytes; an empty string clears the file.`;
          const limitError = async (result: SkillNotesLimitResult, target: "skill_notes" | "skill_notes_edit") => ({
            status: "error",
            error: "skill_notes_limit_exceeded",
            saved: false,
            target,
            skill: skillName,
            scope,
            ...(result.path ? { path: result.path } : {}),
            current_bytes: result.currentBytes,
            proposed_bytes: result.proposedBytes,
            limit_bytes: result.limitBytes,
            current_notes: await revealNotes(),
            message: `Not saved: the proposed ${scope} NOTES.md would use ${result.proposedBytes.toLocaleString()} persisted UTF-8 bytes; the limit is ${result.limitBytes.toLocaleString()} bytes (current file: ${result.currentBytes.toLocaleString()} bytes). Existing notes are unchanged. Reaching this cap usually means the notes are carrying knowledge that should be searchable instead: demote every entry that is not needed on every load into a Memory Space via save_memory({}), and keep here only what a reader of the skill needs in front of them each time. Then replace this same file with save_memory({ skill: "${skillName}", notes: "<full distilled text>" }). Do not spill them into another scope or skill. If current_notes is marked truncated, obtain the complete NOTES.md before replacing it.`,
          });

          if (notesEdit !== undefined) {
            const editResult = overlayProjectId
              ? await replaceProjectSkillOverlayNotes({
                  projectId: overlayProjectId,
                  library: "skills",
                  name: skillName,
                  content: notesEdit,
                })
              : scope === "project"
                ? await replaceProjectSkillNotes({
                    projectId: resolved.projectId!,
                    library: resolved.projectLibrary!,
                    name: skillName,
                    content: notesEdit,
                  })
                : await replaceSkillNotes(destDir, notesEdit);
            if (sessionKey) {
              clearFailures(sessionKey);
            }
            if (isSkillNotesLimitResult(editResult)) {
              console.log(
                `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} skipped=${editResult.reason} current_bytes=${editResult.currentBytes} proposed_bytes=${editResult.proposedBytes}`,
              );
              return await limitError(editResult, "skill_notes_edit");
            }
            const editPath = skillNotesResultPath(editResult);
            console.log(
              `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} notes_replaced cleared=${editResult.cleared}`,
            );
            return {
              saved: true,
              target: "skill_notes_edit",
              skill: skillName,
              scope,
              ...(editPath ? { path: editPath } : {}),
              cleared: editResult.cleared,
              current_notes: await revealNotes(),
              message: editResult.cleared
                ? `Cleared ${skillName}'s NOTES.md in ${scopeLabel}.`
                : `Replaced ${skillName}'s NOTES.md in ${scopeLabel} with the supplied text.`,
            };
          }

          const skillEntry = `- ${formatFriendlyDate(now)} [${kind}] ${lessonRaw}`;
          const result = overlayProjectId
            ? await appendProjectSkillOverlayNote({
                projectId: overlayProjectId,
                library: "skills",
                name: skillName,
                entry: skillEntry,
              })
            : scope === "project"
              ? await appendProjectSkillNote({
                  projectId: resolved.projectId!,
                  library: resolved.projectLibrary!,
                  name: skillName,
                  entry: skillEntry,
                })
              : await (async () => {
                  const other = await readSkillNoteSources(skillName, {
                    workspaceDir,
                    workspaceSkillDir,
                  });
                  return await appendSkillNote(destDir, skillEntry, [scope === "agent" ? other.shared : other.user]);
                })();
          if (sessionKey) {
            clearFailures(sessionKey);
          }
          const resultPath = skillNotesResultPath(result);
          if (!result.written) {
            console.log(
              `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} skipped=${result.reason}`,
            );
            if (isSkillNotesLimitResult(result)) {
              return await limitError(result, "skill_notes");
            }
            return {
              saved: false,
              target: "skill_notes",
              skill: skillName,
              scope,
              ...(resultPath ? { path: resultPath } : {}),
              entry: skillEntry,
              current_notes: await revealNotes(),
              message: `Skipped: a near-identical lesson is already in ${skillName}'s applicable notes (see current_notes). If you meant to record a distinct lesson, phrase it differently (dedup compares lesson tokens, not exact strings). ${bulkEditHint}`,
            };
          }
          console.log(
            `[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} bytes=${skillEntry.length}`,
          );
          return {
            saved: true,
            target: "skill_notes",
            skill: skillName,
            scope,
            ...(resultPath ? { path: resultPath } : {}),
            entry: skillEntry,
            current_notes: await revealNotes(),
            message: `Saved to ${skillName}/NOTES.md in ${scopeLabel}. Every future skills_load of '${skillName}' now carries this lesson in the prompt, for every agent that loads it. Review current_notes on that basis: drop entries that are stale, wrong or duplicated, and demote any that relate to the skill but are not needed on every load -- those belong in a Memory Space via save_memory({}), where search finds them when they matter. ${bulkEditHint}`,
          };
        }

        // ---- Route B: explicit memory system target (GUIDE, no write) -----
        if (targetSlug) {
          const row = getMemorySystem(targetSlug);
          if (!row) {
            const accessible = accessibleSystems(agentId, memoryPolicies);
            const accessibleList = accessible.length
              ? accessible.map((s) => `\`${s.slug}\``).join(", ")
              : "(none — ask the operator to grant access via the Memories UI)";
            return err(
              "system_not_found",
              `No memory system with slug "${targetSlug}". Writable to you: ${accessibleList}.`,
            );
          }
          // This is write guidance, so read-only `use` must not reveal a path
          // the caller is then instructed to mutate. The file boundary repeats
          // the same Memory-aware check; this guard keeps routing honest too.
          const access = accessCheck(row, agentId, memoryPolicies);
          if (!access.w) {
            return err(
              "write_access_denied",
              `Agent "${agentId ?? "(unknown)"}" cannot write to "${targetSlug}". Use a manage project/global connection, the canonical primary owner, or a retained legacy write grant.`,
            );
          }
          const target = await resolveMemoryWorkspaceTarget(row);
          console.log(
            `[memory-systems] save_memory agent=${agentId} guide_for=${row.slug} audience=${row.audience} write=${access.w}`,
          );
          return renderSingleSystemGuideForConversation(
            row,
            target,
            memoryWriteScopeLabel(row, agentId, memoryPolicies),
            { agentId, sessionId: context.sessionId, refresh: refreshGuide },
          );
        }

        // ---- Route C: no target -> list writable systems (GUIDE, no write)
        // Triggered when neither skill nor target_slug is passed AND no
        // bare `lesson` is provided. (Bare lesson falls through to the
        // engram-core fallback below.)
        if (!lessonRaw) {
          const accessible = accessibleSystems(agentId, memoryPolicies);
          if (accessible.length === 0) {
            return err(
              "no_writable_systems",
              `No Memory Spaces are writable by "${agentId ?? "(unknown)"}". Use a manage project/global connection, the agent's primary Memory Space, or a writable legacy direct grant.`,
            );
          }
          const resolved = await resolveMemoryWorkspaceTargets(accessible);
          // Never fall back silently into a Space this project only gets from
          // a project above it: when that is the only writable one, the agent
          // sees the list, labelled with where the Space comes from, and names
          // the target itself (private-repo/1p/plans/projects/sections/07-project-parents.md).
          if (
            accessible.length === 1 &&
            resolved[0].target &&
            !inheritedWriteSource(resolved[0].row, agentId, memoryPolicies)
          ) {
            console.log(
              `[memory-systems] save_memory agent=${agentId} guide_for=${accessible[0].slug} (sole writable)`,
            );
            return renderSingleSystemGuideForConversation(
              resolved[0].row,
              resolved[0].target,
              memoryWriteScopeLabel(resolved[0].row, agentId, memoryPolicies),
              { agentId, sessionId: context.sessionId, refresh: refreshGuide },
            );
          }
          console.log(`[memory-systems] save_memory agent=${agentId} list_writable=${accessible.length}`);
          return renderSystemList(resolved, agentId, memoryPolicies);
        }

        // ---- Route D: bare-lesson — refused.
        //
        // The v1 engram-core fallback that used to write into the workspace's
        // <root>/engram/memory.md is gone. Every workspace that needs memory
        // now has a registered memory system (via the v0.2.2 upgrade); skills
        // have NOTES.md. There is no third destination, so a bare lesson
        // without `target_slug` or `skill` is always a routing mistake.
        if (lessonRaw.length > 1200) {
          return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
        }
        console.log(`[memory-systems] save_memory agent=${agentId} bare_lesson_refused`);
        const accessibleForLesson = accessibleSystems(agentId, memoryPolicies);
        const refusalLines = [
          "# Bare-lesson save not supported",
          "",
          '`save_memory({ lesson: "..." })` with no `target_slug` and no `skill` has no valid destination. The legacy v1 engram-core fallback (`<workspace>/engram/memory.md`) has been removed — every memory write now lands in either a registered memory system (Fold-indexed, surfaced in `context_search`) or a skill\'s NOTES.md (rides with the skill).',
          "",
          "Pick one and re-call:",
          "",
          '- `save_memory({ target_slug: "<slug>" })` — fetches the system\'s READ.md + WRITE.md so you can file the lesson there.',
          '- `save_memory({ skill: "<name>", lesson: "..." })` — only if this is a lesson about how to use a specific skill.',
          "",
        ];
        if (accessibleForLesson.length > 0) {
          const resolved = await resolveMemoryWorkspaceTargets(accessibleForLesson);
          refusalLines.push("---");
          refusalLines.push("");
          refusalLines.push(renderSystemList(resolved, agentId, memoryPolicies));
        } else {
          refusalLines.push("---");
          refusalLines.push("");
          refusalLines.push(
            "No writable memory systems are registered for you. Ask the operator to register one (the v0.2.2 upgrade does this per workspace), or use the skill-notes route if this lesson is really about a skill.",
          );
        }
        return refusalLines.join("\n");
      } catch (error) {
        if (error instanceof MemoryWorkspaceTargetError) {
          return err(error.code, error.message);
        }
        return err("save_failed", (error as Error).message);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Memory-system helpers
// ---------------------------------------------------------------------------

interface AccessFlags {
  r: boolean;
  w: boolean;
  s: boolean;
}

/** Resolve the same primary/project/global/legacy rights as context_search. */
export function accessCheck(
  row: MemorySystemRow,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): AccessFlags {
  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy: memorySystemScopePolicy(policies, row.slug),
  });
  return { r: access.read, w: access.write, s: access.search };
}

/** Memory systems this agent has write access to. */
export function accessibleSystems(
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): MemorySystemRow[] {
  return listMemorySystems()
    .filter((row) => accessCheck(row, agentId, policies).w)
    .toSorted((left, right) => {
      const priority = memoryWritePriority(left, agentId, policies) - memoryWritePriority(right, agentId, policies);
      return priority || left.slug.localeCompare(right.slug);
    });
}

/**
 * The project a writable Space comes from when this project only gets it from
 * a level above, or null when the write is the project's own (or not a
 * project write at all).
 */
function inheritedWriteSource(
  row: MemorySystemRow,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): { projectName: string; depth: number } | null {
  const policy = memorySystemScopePolicy(policies, row.slug);
  if (row.space_kind !== "shared" || !policy.projectWrite || !policy.inheritedFrom) {
    return null;
  }
  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy,
  });
  return access.write && access.scope === "project" ? policy.inheritedFrom : null;
}

/**
 * Write order: the project's own Spaces, then those it gets from the levels
 * above (nearest first), then the agent's primary, then Global, then legacy.
 * With no parent there is nothing inherited, so the order is the one flat
 * projects always had.
 */
function memoryWritePriority(
  row: MemorySystemRow,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): number {
  const policy = memorySystemScopePolicy(policies, row.slug);
  if (row.space_kind === "shared" && policy.projectLinked && policy.projectWrite && !policy.inheritedFrom) {
    return 0;
  }
  const inherited = inheritedWriteSource(row, agentId, policies);
  if (inherited) {
    return 1 + inherited.depth / 10;
  }

  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy,
  });
  if (access.primaryOwner) {
    return 2;
  }
  if (row.space_kind === "shared" && policy.global && policy.globalWrite) {
    return 3;
  }
  return 4;
}

function memoryWriteScopeLabel(
  row: MemorySystemRow,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): string {
  const policy = memorySystemScopePolicy(policies, row.slug);
  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy,
  });
  const labels: string[] = [];
  const inherited = inheritedWriteSource(row, agentId, policies);
  if (inherited) {
    labels.push(`from project ${inherited.projectName}`);
  } else if (row.space_kind === "shared" && policy.projectLinked && policy.projectWrite) {
    labels.push("current project");
  }
  if (access.primaryOwner) {
    labels.push("primary agent");
  }
  if (row.space_kind === "shared" && policy.global && policy.globalWrite) {
    labels.push("global");
  }
  if (labels.length === 0 && access.write) {
    labels.push("legacy direct grant");
  }
  return labels.join(", ");
}

/** Read WRITE.md for a system; fallback writer guidance uses the inbox path
 * already resolved from the registered physical layout. */
function readWriteMd(systemRoot: string, inboxPath: string): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    return require("fs").readFileSync(writePath, "utf8") as string;
  } catch {
    return `_(WRITE.md is missing. Put ordinary content in \`${inboxPath}/\` with a dated filename such as \`YYYY-MM-DD-short-slug.md\`. Make the note self-contained and searchable: name its subject, context, provenance and uncertainty in plain language. Do not invent a taxonomy. Sleep cannot run until an operator repairs this contract.)_`;
  }
}

/** Read READ.md for the Space's purpose and save/recall boundary. Missing
 *  guidance never justifies inferring scope from its folder layout. */
function readReadMd(systemRoot: string): string {
  const readPath = path.join(systemRoot, "READ.md");
  try {
    return require("fs").readFileSync(readPath, "utf8") as string;
  } catch {
    return "_(READ.md is missing. Use the Space's stated purpose to decide whether this knowledge belongs here; do not infer its scope from the folder layout. Sleep cannot run until an operator repairs this contract.)_";
  }
}

// ---------------------------------------------------------------------------
// Markdown guide renderers
// ---------------------------------------------------------------------------

const GUIDE_LINE =
  "> Read `READ.md` to confirm that this Space fits, then follow `WRITE.md` for the intake path and note content.";

const PUBLIC_NOTE =
  "_**Public audience**: this system is readable by external users (customer-facing bots, support endpoints, etc.). Do not save credentials, internal hostnames, customer PII, unreleased product details, security info, or anything embarrassing if leaked. If unsure, pick an `internal` system instead._";

function renderWorkspaceTarget(target: MemoryWorkspaceTarget): string[] {
  const parameters = {
    workspaceId: target.workspaceId,
    ...(target.basePath ? { basePath: target.basePath } : {}),
    path: target.pathTemplate,
  };
  return [
    "- **Guarded Workspace target**:",
    "```json",
    JSON.stringify(parameters, null, 2),
    "```",
    target.basePath
      ? `  Use this exact \`workspaceId\` and \`basePath\`. Replace the dated filename for an ordinary inbox note.${target.libraryPath ? ` Use \`${target.libraryPath}/\` only for an intact source or reference file.` : " This Space has no established library route; admit an intact source through the inbox and do not create a library folder."}`
      : `  This Memory root is the Workspace root, so omit \`basePath\`. Replace the dated filename for an ordinary inbox note.${target.libraryPath ? ` Use \`${target.libraryPath}/\` only for an intact source or reference file.` : " This Space has no established library route; admit an intact source through the inbox and do not create a library folder."}`,
  ];
}

function memoryGuideDescription(row: MemorySystemRow): string | null {
  const summary = row.summary?.trim();
  if (summary) {
    return summary;
  }
  const purpose = row.purpose?.trim();
  return purpose ? purpose.split(/\r?\n/, 1)[0].trim() : null;
}

function appendQuotedDescription(lines: string[], description: string): void {
  for (const line of description.split(/\r?\n/)) {
    lines.push(line ? `> ${line}` : ">");
  }
}

function renderSingleSystemGuide(row: MemorySystemRow, target: MemoryWorkspaceTarget, writeScopeLabel: string): string {
  const lines: string[] = [];
  const description = memoryGuideDescription(row);
  const writeMd = readWriteMd(row.system_root, target.inboxPath);
  const isNewEngramSpace = writeContractRequiresEngramCleanup(writeMd);
  lines.push(`# Memory System: \`${row.slug}\``);
  if (description) {
    lines.push("");
    appendQuotedDescription(lines, description);
  }
  lines.push("");
  lines.push(GUIDE_LINE);
  lines.push("");
  lines.push(`- **Writable through**: ${writeScopeLabel}`);
  lines.push(`- **Root**: \`${row.system_root}\``);
  lines.push(...renderWorkspaceTarget(target));
  lines.push(`- **Audience**: ${row.audience}`);
  // Legacy engrams index the whole system root (root-level inbox/, engram/concepts/);
  // modern two-zone systems only index the `memory/` subtree. Branch on the flag so
  // agents don't file into a non-indexed `memory/` subdir on legacy engrams.
  if (row.is_legacy_engram) {
    lines.push(
      `- **Fold-indexed zone**: this legacy Space's registered root, \`${row.system_root}\`, is indexed for semantic search.`,
    );
  } else {
    lines.push(
      `- **Fold-indexed zone**: everything under \`${row.system_root}/memory\` is indexed for semantic search. Root contracts, \`system/\` and other root-level siblings are not indexed.`,
    );
  }
  if (row.audience === "public") {
    lines.push("");
    lines.push(PUBLIC_NOTE);
  }
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## READ.md (when this Space applies)");
  lines.push("");
  lines.push(readReadMd(row.system_root));
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## WRITE.md (where and how to write)");
  lines.push("");
  lines.push(writeMd);
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## How to save");
  lines.push("");
  const destGuidance = target.libraryPath
    ? `Create ordinary durable notes only in \`${target.inboxPath}/\`. Put intact retained source or reference files only in \`${target.libraryPath}/\`.`
    : `Create ordinary durable notes only in \`${target.inboxPath}/\`. This Space has no established library route, so admit an intact source through that inbox and let Engram file it; do not invent a library folder.`;
  if (isNewEngramSpace) {
    lines.push(
      "This Space has not slept yet. Use the inbox for every ordinary note and do not create folders or edit root contracts; Engram will establish the shape during sleep.",
    );
    lines.push("");
  }
  lines.push(
    "1. Use READ.md to confirm that the knowledge belongs in this Space. Use WRITE.md for the permitted intake path and what the note must contain; neither file authorises another destination for new files.",
  );
  lines.push(`2. ${destGuidance}`);
  lines.push(
    "3. Use guarded `workspace_write_file` to create the file. Use a dated, kebab-case filename such as `YYYY-MM-DD-short-slug.md` for an ordinary note.",
  );
  lines.push(
    "4. Use `workspace_edit_file` only for a small, clear correction to an existing durable memory file. If the target is uncertain, create an inbox note instead.",
  );
  lines.push(
    "5. Do not create files elsewhere, move or delete files, edit SUMMARY/RECALL/READ/WRITE/NOTES/system, or reshape the Space. Engram owns that maintenance during sleep.",
  );
  lines.push("");
  lines.push(
    "If this isn't the right system after all, call `save_memory({})` (no args) to see every system you can write to.",
  );
  return lines.join("\n");
}

function renderSingleSystemGuideForConversation(
  row: MemorySystemRow,
  target: MemoryWorkspaceTarget,
  writeScopeLabel: string,
  context: { agentId?: string; sessionId?: string; refresh: boolean },
): string | Record<string, unknown> {
  const guide = renderSingleSystemGuide(row, target, writeScopeLabel);
  const sessionId = context.sessionId?.trim();
  if (!sessionId) {
    return guide;
  }

  pruneMemoryGuideCache();
  const key = JSON.stringify([sessionId, context.agentId ?? "", row.slug]);
  const fingerprint = createHash("sha256").update(guide, "utf8").digest("hex");
  const previous = memoryGuideCache.entries.get(key);

  if (!context.refresh && previous?.fingerprint === fingerprint) {
    return {
      status: "unchanged",
      target_slug: row.slug,
      message: `The complete guide for '${row.slug}' was already returned in this conversation and is unchanged. Reuse its READ.md, WRITE.md and guarded Workspace target. If it is no longer in context, call save_memory({ target_slug: "${row.slug}", refresh: true }).`,
    };
  }

  memoryGuideCache.entries.delete(key);
  memoryGuideCache.entries.set(key, { fingerprint });
  pruneMemoryGuideCache();
  return guide;
}

function renderSystemList(
  entries: MemoryWorkspaceResolution[],
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): string {
  const lines: string[] = [];
  const availableCount = entries.filter((entry) => entry.target).length;
  const unavailableCount = entries.length - availableCount;
  lines.push(
    `# Writable Memory Systems (${availableCount} available${unavailableCount ? `, ${unavailableCount} unavailable` : ""})`,
  );
  lines.push("");
  lines.push(GUIDE_LINE);
  lines.push("");
  lines.push(
    'Pick the system that fits your content, then call `save_memory({ target_slug: "<slug>" })` for its guarded inbox target and library guidance.',
  );
  lines.push(
    "For project-specific knowledge, prefer a **current project** Memory Space. Use **primary agent** for personal, cross-project or role-specific knowledge.",
  );
  if (entries.some(({ row }) => inheritedWriteSource(row, agentId, policies))) {
    lines.push(
      "A Space marked **from project <name>** comes from a project above this one, and every project under that one reads it: save there only what is about that project.",
    );
  }
  lines.push("");
  entries.forEach(({ row, target, error }, i) => {
    const audienceTag = row.audience === "public" ? "public ⚠️" : "internal";
    lines.push(`## ${i + 1}. \`${row.slug}\``);
    const description = memoryGuideDescription(row);
    if (description) {
      appendQuotedDescription(lines, description);
    }
    lines.push("");
    lines.push(`- **Writable through**: ${memoryWriteScopeLabel(row, agentId, policies)}`);
    lines.push(`- **Root**: \`${row.system_root}\``);
    if (target) {
      lines.push(...renderWorkspaceTarget(target));
    } else {
      lines.push(
        `- **Guarded target unavailable**: ${error?.message ?? "Ask the operator to inspect this Memory Space."}`,
      );
    }
    lines.push(`- **Audience**: ${audienceTag}`);
    lines.push("");
  });
  lines.push("---");
  lines.push("");
  lines.push("## Next steps");
  lines.push("");
  lines.push("1. Pick the system that fits your content.");
  lines.push(
    '2. Call `save_memory({ target_slug: "<slug>" })` to fetch that system\'s READ.md, WRITE.md and guarded target.',
  );
  lines.push(
    "3. Create ordinary durable notes only in the returned inbox path. Use the library only for an intact retained source/reference file, or make a small clear edit to an existing durable memory file.",
  );
  lines.push("");
  const hasPublic = entries.some(({ row }) => row.audience === "public");
  if (hasPublic) {
    lines.push(PUBLIC_NOTE);
  }
  return lines.join("\n");
}
