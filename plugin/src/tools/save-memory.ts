/**
 * save_memory -- routing + permission guide for the LLM's memory writes.
 *
 * Two response modes:
 *
 * 1. Memory-system route (target_slug set, or no target with content/empty):
 *    The tool does NOT write. It returns a markdown guide:
 *      - target_slug set OR exactly one writable system: full WRITE.md inline
 *        + system root path + audience + purpose.
 *      - Multiple writable systems: a project-first list (slug, write scope,
 *        root, audience, purpose), no WRITE.md contents -- the LLM picks one,
 *        then calls again with target_slug.
 *    The LLM then reads WRITE.md, decides the destination path inside the
 *    system root, and writes the file itself via the guarded
 *    `workspace_write_file` or `workspace_edit_file` tools. A warning
 *    surfaces in every response: not
 *    reading WRITE.md before saving can destabilise the system.
 *
 * 2. Direct-write route (skill notes):
 *    `skill` + `lesson` -> append to that skill's NOTES.md. The only route
 *    where save_memory has side effects. Notes follow the resolved skill by
 *    default and may be directed with `scope`:
 *      - "project": next to a project-owned skill's SKILL.md.
 *      - "shared": ~/.openclaw/custom-skills/<skill>/NOTES.md --
 *        instance-shared, every agent's loads surface it.
 *      - "agent": <workspace>/skills/<skill>/NOTES.md -- private to the
 *        calling agent's workspace.
 *    Lower-scope note folders are created on demand and hold only NOTES.md;
 *    project notes live inside the existing project skill bundle. Notes are
 *    never written next to deploy-managed global/role/skill-data directories.
 *    `lesson` alone (no skill, no target) is refused — the v1
 *    engram/memory.md fallback is gone.
 */

import * as path from "path";
import { clearFailures } from "../turn-failures.js";
import { isAgentSandboxed } from "../agent-sandbox.js";
import { appendProjectSkillNote, getSessionProjectId } from "../projects.js";
import { resolveSkillWithContext } from "../skill-resolution.js";
import {
  appendSkillNote,
  readSkillNoteSources,
  sharedSkillNotesDir,
  userSkillNotesDir,
} from "../skill-notes.js";
import {
  getMemorySystem,
  listMemorySystems,
  readSettings,
  type MemorySystemRow,
} from "../memory-systems.js";
import { resolveMemorySystemAccess } from "../memory-system-access.js";
import {
  memorySystemScopePolicy,
  resolveMemorySystemScopePolicies,
} from "../memory-system-access-store.js";
import type { WorkspaceCallerContext } from "../workspace-access.js";
import { workspaceFindByLocalPath } from "./workspace-manager.js";

function err(code: string, message: string) {
  return { status: "error", error: code, message };
}

type MemoryWorkspaceTarget = {
  workspaceId: string;
  basePath?: string;
  pathTemplate: string;
};

class MemoryWorkspaceTargetError extends Error {
  constructor(
    readonly code:
      | "memory_workspace_not_registered"
      | "memory_workspace_path_mismatch",
    message: string,
  ) {
    super(message);
    this.name = "MemoryWorkspaceTargetError";
  }
}

/**
 * Resolve a Memory Space through its stored container path. Names and slugs
 * are deliberately not accepted here: guarded Workspace tools require the
 * exact registered Workspace UUID, and the Memory root must remain inside it.
 */
async function resolveMemoryWorkspaceTarget(
  row: MemorySystemRow,
): Promise<MemoryWorkspaceTarget> {
  const workspace = await workspaceFindByLocalPath(row.workspace_path);
  if (!workspace) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_not_registered",
      `Memory Space "${row.slug}" has no registered Workspace for its configured container path. Ask the operator to repair the Memory Space registration before saving.`,
    );
  }

  const workspaceRoot = path.resolve(workspace.localPath);
  const memoryRoot = path.resolve(row.system_root);
  const relativeRoot = path.relative(workspaceRoot, memoryRoot);
  if (
    relativeRoot === ".." ||
    relativeRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeRoot)
  ) {
    throw new MemoryWorkspaceTargetError(
      "memory_workspace_path_mismatch",
      `Memory Space "${row.slug}" is outside its registered Workspace. Ask the operator to repair the Memory Space paths before saving.`,
    );
  }

  const basePath = relativeRoot
    ? relativeRoot.split(path.sep).join("/")
    : undefined;
  return {
    workspaceId: workspace.id,
    ...(basePath ? { basePath } : {}),
    pathTemplate: row.is_legacy_engram
      ? "<path-from-WRITE.md>.md"
      : "memory/<path-from-WRITE.md>.md",
  };
}

async function resolveMemoryWorkspaceTargets(
  rows: MemorySystemRow[],
): Promise<Array<{ row: MemorySystemRow; target: MemoryWorkspaceTarget }>> {
  return Promise.all(
    rows.map(async (row) => ({
      row,
      target: await resolveMemoryWorkspaceTarget(row),
    })),
  );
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

export function createSaveMemoryTool(
  workspaceDir?: string,
  context: WorkspaceCallerContext = {},
) {
  const { agentId, sessionKey } = context;
  return {
    name: "save_memory",
    label: "Save Memory",
    description:
      "Save a learning. Two destinations:\n" +
      "- `{ skill, lesson }` — appends one line to that skill's NOTES.md. Project-owned skills always use their project bundle; other skills default to shared notes and may use agent scope.\n" +
      "- `{ target_slug }` — returns that memory system's READ.md + WRITE.md + root path. You then use the guarded `workspace_write_file` or `workspace_edit_file` tools following WRITE.md's filing rules.\n" +
      "- `{}` — list memory systems you can write to, with current-project Spaces first.\n\n" +
      "`{ lesson }` alone is refused — pick `skill` or `target_slug`.",
    parameters: {
      type: "object",
      properties: {
        target_slug: {
          type: "string",
          description:
            "Optional. Memory system slug (for example 'engram' or 'easy-support-kb'). The tool requires effective primary, project, global or retained legacy write access, then returns READ.md, WRITE.md and the root path.",
        },
        skill: {
          type: "string",
          description:
            "Optional. Exact name of the skill this lesson belongs to (e.g. 'flowdown-compiler-node'). When set with `lesson`, the lesson is appended to that skill's NOTES.md immediately. Mutually exclusive with `target_slug`.",
        },
        lesson: {
          type: "string",
          description:
            "One clear sentence describing what to remember. Required for the skill-notes route (`skill` + `lesson`). Max 1200 chars. Ignored for memory-system routes (those use the LLM-written file body, not this param).",
        },
        kind: {
          type: "string",
          description:
            "Optional short tag rendered in brackets before the entry, e.g. [mistake], [preference], [decision], [fact], [workflow], [tool behaviour]. Only used for the skill-notes route.",
        },
        scope: {
          type: "string",
          enum: ["shared", "agent", "project"],
          description:
            "Optional, skill-notes route only. Project-owned skills require \"project\" and default to it. Other skills default to \"shared\" and may use \"agent\". Explicit \"project\" requires a project-owned skill in this chat's project.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>) {
      try {
        // save_memory is available to every agent except passthrough.
        // Effective primary/project/global/legacy access is the boundary here,
        // not a blanket sandbox refusal. Reality check for JAILED agents
        // though: the memory-system route only returns a WRITE guide, and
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
        const now = new Date();
        const projectId = context.projectId?.trim() ||
          (sessionKey ? getSessionProjectId(sessionKey) : undefined);
        let memoryPolicies: ReturnType<typeof resolveMemorySystemScopePolicies> | undefined;
        try {
          memoryPolicies = resolveMemorySystemScopePolicies(
            projectId,
            context.inheritedProjectIds,
          );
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
          if (agentId && isAgentSandboxed(agentId)) {
            return err(
              "sandbox_forbidden",
              "Sandboxed agents can't write skill notes. Use suggestion_record to tell your owner, or save_memory with target_slug for a memory system you have write access to.",
            );
          }
          if (targetSlug) {
            return err("conflicting_targets", "Pass `target_slug` OR `skill`, not both. Memory-system writes don't use the skill route.");
          }
          if (!lessonRaw) {
            return err("nothing_to_save", "Pass `lesson` (one sentence) when saving to a skill's NOTES.md.");
          }
          if (lessonRaw.length > 1200) {
            return err("invalid_lesson", "lesson too long -- keep it to one or two sentences (max 1200 chars)");
          }
          if (scopeRaw && !["shared", "agent", "project"].includes(scopeRaw)) {
            return err("invalid_scope", `scope must be "shared", "agent" or "project" (got "${scopeRaw}").`);
          }
          const resolved = await resolveSkillWithContext(skillName, {
            workspaceDir,
            agentId,
            sessionKey,
          });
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
            return err("no_workspace", "This agent has no workspace, so `scope: \"agent\"` has nowhere to write. Use the default scope instead.");
          }
          if (scope === "project" && !resolved.projectId) {
            return err(
              "project_skill_required",
              `skill '${skillName}' resolves outside this project. Create or copy it into the project before writing project-scoped notes.`,
            );
          }
          const workspaceSkillDir = resolved.source === "workspace" ? resolved.dir : undefined;
          const destDir = scope === "project"
            ? resolved.dir
            : scope === "agent"
              ? userSkillNotesDir(skillName, workspaceDir as string, workspaceSkillDir)
              : sharedSkillNotesDir(skillName);
          const skillEntry = `- ${formatFriendlyDate(now)} [${kind}] ${lessonRaw}`;
          const result: { written: boolean; reason?: string; path?: string } = scope === "project"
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
                return await appendSkillNote(destDir, skillEntry, [
                  scope === "agent" ? other.shared : other.user,
                ]);
              })();
          if (sessionKey) clearFailures(sessionKey);
          const scopeLabel = scope === "project"
            ? "the project skill"
            : scope === "agent"
              ? "your workspace folder"
              : "the shared skills folder";
          if (!result.written) {
            console.log(`[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} skipped=${result.reason}`);
            return {
              saved: false,
              target: "skill_notes",
              skill: skillName,
              scope,
              ...(result.path ? { path: result.path } : {}),
              entry: skillEntry,
              message: `Skipped: a near-identical lesson is already in ${skillName}'s applicable notes. If you meant to record a distinct lesson, phrase it differently (dedup compares lesson tokens, not exact strings).`,
            };
          }
          console.log(`[memory-systems] save_memory agent=${agentId} skill=${skillName} scope=${scope} bytes=${skillEntry.length}`);
          return {
            saved: true,
            target: "skill_notes",
            skill: skillName,
            scope,
            ...(result.path ? { path: result.path } : {}),
            entry: skillEntry,
            message: `Saved to ${skillName}/NOTES.md in ${scopeLabel}. Future skills_load calls for '${skillName}' will surface this lesson under the skill-notes sections.`,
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
          console.log(`[memory-systems] save_memory agent=${agentId} guide_for=${row.slug} audience=${row.audience} write=${access.w}`);
          return renderSingleSystemGuide(
            row,
            target,
            memoryWriteScopeLabel(row, agentId, memoryPolicies),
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
          if (accessible.length === 1) {
            console.log(`[memory-systems] save_memory agent=${agentId} guide_for=${accessible[0].slug} (sole writable)`);
            return renderSingleSystemGuide(
              resolved[0].row,
              resolved[0].target,
              memoryWriteScopeLabel(resolved[0].row, agentId, memoryPolicies),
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
          "`save_memory({ lesson: \"...\" })` with no `target_slug` and no `skill` has no valid destination. The legacy v1 engram-core fallback (`<workspace>/engram/memory.md`) has been removed — every memory write now lands in either a registered memory system (Fold-indexed, surfaced in `context_search`) or a skill's NOTES.md (rides with the skill).",
          "",
          "Pick one and re-call:",
          "",
          "- `save_memory({ target_slug: \"<slug>\" })` — fetches the system's READ.md + WRITE.md so you can file the lesson there.",
          "- `save_memory({ skill: \"<name>\", lesson: \"...\" })` — only if this is a lesson about how to use a specific skill.",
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
          refusalLines.push("No writable memory systems are registered for you. Ask the operator to register one (the v0.2.2 upgrade does this per workspace), or use the skill-notes route if this lesson is really about a skill.");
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

interface AccessFlags { r: boolean; w: boolean; s: boolean; }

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
    .sort((left, right) => {
      const priority = memoryWritePriority(left, agentId, policies) -
        memoryWritePriority(right, agentId, policies);
      return priority || left.slug.localeCompare(right.slug);
    });
}

function memoryWritePriority(
  row: MemorySystemRow,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): number {
  const policy = memorySystemScopePolicy(policies, row.slug);
  if (row.space_kind === "shared" && policy.projectLinked && policy.projectWrite) return 0;

  const access = resolveMemorySystemAccess({
    agentId,
    spaceKind: row.space_kind,
    ownerAgentId: row.owner_agent_id,
    access: row.access_json,
    policy,
  });
  if (access.primaryOwner) return 1;
  if (row.space_kind === "shared" && policy.global && policy.globalWrite) return 2;
  return 3;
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
  if (row.space_kind === "shared" && policy.projectLinked && policy.projectWrite) {
    labels.push("current project");
  }
  if (access.primaryOwner) labels.push("primary agent");
  if (row.space_kind === "shared" && policy.global && policy.globalWrite) {
    labels.push("global");
  }
  if (labels.length === 0 && access.write) labels.push("legacy direct grant");
  return labels.join(", ");
}

/** Read WRITE.md for a system; fallback message if missing. The fallback names
 *  the canonical inbox path, which differs by layout: legacy engrams file at
 *  the root `inbox/`, modern systems under `memory/inbox/`. */
function readWriteMd(systemRoot: string, isLegacyEngram: boolean): string {
  const writePath = path.join(systemRoot, "WRITE.md");
  try {
    return require("fs").readFileSync(writePath, "utf8") as string;
  } catch {
    const inbox = isLegacyEngram ? "`inbox/`" : "`memory/inbox/`";
    return `_(WRITE.md missing from this system. Apply minimal filing: drop content into ${inbox} with a dated filename like \`YYYY-MM-DD-short-slug.md\`. Consider creating WRITE.md to capture the filing rules going forward.)_`;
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

function renderWorkspaceTarget(
  target: MemoryWorkspaceTarget,
): string[] {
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
      ? "  Use this exact `workspaceId` and `basePath`. Replace only the `path` placeholder with the destination selected from WRITE.md."
      : "  This Memory root is the Workspace root, so omit `basePath`. Replace only the `path` placeholder with the destination selected from WRITE.md.",
  ];
}

function renderSingleSystemGuide(
  row: MemorySystemRow,
  target: MemoryWorkspaceTarget,
  writeScopeLabel: string,
): string {
  const lines: string[] = [];
  const title = row.purpose ? `\`${row.slug}\` — ${row.purpose.split("\n")[0].trim()}` : `\`${row.slug}\``;
  const settings = readSettings(row.system_root);
  const styleSkill = settings.memory_write_skill;
  lines.push(`# Memory System: ${title}`);
  lines.push("");
  lines.push(WARNING_LINE);
  lines.push("");
  lines.push(`- **Writable through**: ${writeScopeLabel}`);
  lines.push(`- **Root**: \`${row.system_root}\``);
  lines.push(...renderWorkspaceTarget(target));
  lines.push(`- **Audience**: ${row.audience}`);
  if (row.categories.length > 0) {
    lines.push(`- **Categories**: ${row.categories.join(", ")}`);
  }
  if (styleSkill) {
    lines.push(`- **Write protocol skill**: \`${styleSkill}\` — load with \`skills_load\` for the canonical writer rules. WRITE.md below carries this system's local tweaks (if any).`);
  }
  // Legacy engrams index the whole system root (root-level inbox/, engram/concepts/);
  // modern two-zone systems only index the `memory/` subtree. Branch on the flag so
  // agents don't file into a non-indexed `memory/` subdir on legacy engrams.
  const indexedRoot = row.is_legacy_engram ? row.system_root : `${row.system_root}/memory`;
  const indexLabel = row.is_legacy_engram ? "root" : "`memory/`";
  const outsideLabel = row.is_legacy_engram
    ? "root-level files, `engram/`, `inbox/`"
    : "`memory/` siblings";
  lines.push(`- **Fold-indexed zone**: everything under \`${indexedRoot}\` is indexed for semantic search. Anything outside ${indexLabel} (\`system/\`, ${outsideLabel}, \`suggestions/\`) is NOT indexed.`);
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
  lines.push(readWriteMd(row.system_root, row.is_legacy_engram));
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("## How to save");
  lines.push("");
  // Legacy engrams keep inbox/concepts at the system root (or under engram/);
  // modern systems nest everything under memory/. Keep the path guidance in
  // step "decide the destination" consistent with the Fold-indexed zone above.
  const destGuidance = row.is_legacy_engram
    ? "Most entries land in `inbox/` (Fold-indexed, picked up by the engram sleep agent for consolidation); some systems route straight into `concepts/<cat>/` or `events/`. Everything under the system root is indexed except `system/` and `suggestions/`."
    : "Most entries land in `memory/inbox/` (Fold-indexed, picked up by the engram sleep agent for consolidation); some systems route straight into `memory/concepts/<cat>/` or `memory/events/`. Everything under `memory/` is indexed; nothing else is.";
  if (styleSkill) {
    lines.push(
      `1. If you haven't already, \`skills_load({ name: "${styleSkill}" })\` to get the canonical writer protocol. Then apply any local overrides in WRITE.md above.`,
    );
    lines.push(
      `2. Decide the destination path inside the system root. ${destGuidance}`,
    );
    lines.push(
      "3. Use the guarded `workspace_write_file` tool to create the file, or `workspace_edit_file` to update an existing file. Pick a dated, kebab-case filename like `YYYY-MM-DD-short-slug.md` unless the skill or WRITE.md says otherwise.",
    );
    lines.push(
      "4. If your content doesn't fit any rule cleanly, surfaces a gap, or sits between two categories: **note the issue in the file body** AND edit WRITE.md to capture the clarification for future saves. Append a one-line entry to `system/changelog.md` if you change a contract file.",
    );
  } else {
    lines.push(
      `1. Decide the destination path inside the system root per WRITE.md. ${destGuidance}`,
    );
    lines.push(
      "2. Use the guarded `workspace_write_file` tool to create the file, or `workspace_edit_file` to update an existing file. Pick a dated, kebab-case filename like `YYYY-MM-DD-short-slug.md` unless WRITE.md says otherwise.",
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

function renderSystemList(
  entries: Array<{ row: MemorySystemRow; target: MemoryWorkspaceTarget }>,
  agentId?: string,
  policies?: ReturnType<typeof resolveMemorySystemScopePolicies>,
): string {
  const lines: string[] = [];
  lines.push(`# Writable Memory Systems (${entries.length})`);
  lines.push("");
  lines.push(WARNING_LINE);
  lines.push("");
  lines.push(
    "Each system has its own WRITE.md filing rules. Pick the system that fits your content, then call `save_memory({ target_slug: \"<slug>\" })` to get its full WRITE.md.",
  );
  lines.push("For project-specific knowledge, prefer a **current project** Memory Space. Use **primary agent** for personal, cross-project or role-specific knowledge.");
  lines.push("");
  entries.forEach(({ row, target }, i) => {
    const audienceTag = row.audience === "public" ? "public ⚠️" : "internal";
    lines.push(`## ${i + 1}. \`${row.slug}\``);
    if (row.purpose) {
      lines.push(`> ${row.purpose.split("\n")[0].trim()}`);
    }
    lines.push("");
    lines.push(`- **Writable through**: ${memoryWriteScopeLabel(row, agentId, policies)}`);
    lines.push(`- **Root**: \`${row.system_root}\``);
    lines.push(...renderWorkspaceTarget(target));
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
  lines.push("3. Read WRITE.md, decide the destination path, then use guarded `workspace_write_file` to create it or `workspace_edit_file` to update an existing file.");
  lines.push("");
  const hasPublic = entries.some(({ row }) => row.audience === "public");
  if (hasPublic) {
    lines.push(PUBLIC_NOTE);
  }
  return lines.join("\n");
}
