/**
 * skills_load -- load one or more skills by exact name.
 *
 * Resolution order (see the player-one/plugin-sdk/player-one-skills seam, backed by
 *   runtime/src/agents/skills/resolution.ts):
 *   1. Active-project skill (searchable or routed)
 *   2. Workspace-local SKILL.md (agent workspace, depth 1-2 -- the catalog's
 *      `skills/` scope first, then the same walk `skills_search` uses, so a
 *      skill the search reports is a skill this tool loads, #711)
 *   3. Role-scoped skill
 *   4. Instance custom skill
 *   5. Global synced skill
 *   6. Child skill
 *
 * Each hit returns the raw SKILL.md with a one-line source header. Skill
 * notes (accumulated lessons) are then appended from the applicable project,
 * agent-workspace or shared notes home (see ../skill-notes.ts). Project-owned
 * bodies use only their bundled project notes; lower scopes retain the existing
 * workspace and shared note behaviour.
 * Jailed (sandboxed) agents get only their own workspace notes -- shared
 * notes never enter jailed contexts.
 *
 * When multiple skills are requested, every hit is concatenated into a
 * single result (each block separated by `---`) and every miss is rolled
 * into a single trailing suggestions block.
 *
 * On a single miss with no other hits: returns fuzzy-search suggestions
 * so the agent can retry with one of the exact names.
 *
 * Pass `persistent: true` to also pin every successfully-loaded skill into
 * the session's force-loaded set -- the SKILL.md content is rebuilt into the
 * system prompt on every future turn (survives compaction). This subsumes
 * the old `skills_promote` tool. Default false: one-shot inline (content
 * lives in this turn's tool result and may be compacted away).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { normalizeLegacySkillId } from "../../../canon/legacy-names.js";
import { logDebug } from "../../../logger.js";
import { getTaggedLogger } from "../../../logging/tagged-log.js";
import { loadSkill } from "../../../sessions/session-skill-state.js";
import { readAgentToolAllowlistDetailed } from "../../tools/policy/allowlist.js";
import { resolveAgentSkillRole } from "../agent-skill-role.js";
import { formatResolvedSkillSource } from "../output.js";
import { projectSkillScope, readScopeNoteOverlay, readScopeVisibility } from "../project-skill-scope.js";
import {
  describeSkillLookup,
  isSkillName,
  resolveSkillWithContext,
  resolveWorkspaceSkill,
  type ResolvedSkill,
} from "../resolution.js";
import {
  discoverWorkspaceSkills,
  readCanonicalBundledSkill,
  searchSkills,
  type BundledRoots,
  type SearchableSkill,
} from "../sync.js";

/** The two note homes and the project bundle, as the notes module reports them. */
export interface SkillNoteSources {
  project: string | null;
  user: string | null;
  shared: string | null;
}

/** One note home, capped at the load limit. */
export interface LimitedSkillNote {
  content: string;
  truncated: boolean;
  sourceBytes: number;
  loadedBytes: number;
  omittedBytes: number;
  limitBytes: number;
}

/** The note limiter, threaded to the two formatters that render an excerpt. */
type LimitNote = (content: string, limitBytes?: number) => LimitedSkillNote;

/**
 * What this tool cannot reach for itself. The note homes are chunk 08's
 * `skill-notes.ts` and the hint defaults are chunk 13's `prompt-config.ts`; the
 * runtime never imports from the plugin and neither location has been ruled on.
 * The bundle roots are the plugin's for the usual reason: only it knows where
 * its own content sits.
 */
export interface SkillsLoadDeps {
  resolveEffectiveHintedSkills: (agentId: string, workspaceDir?: string) => Promise<Set<string>>;
  readSkillNoteSources: (
    skillName: string,
    opts?: {
      workspaceDir?: string;
      workspaceSkillDir?: string;
      projectSkillDir?: string;
      includeShared?: boolean;
    },
  ) => Promise<SkillNoteSources>;
  limitSkillNoteForLoad: LimitNote;
  bundledRoots: () => BundledRoots;
}

/**
 * Soft output budget for skills_load. Kept under the runtime's
 * TOOL_RESULT_MAX_CHARS (100_000 in
 * runtime/src/agents/pi-embedded-subscribe.tools.ts), which otherwise
 * blunt-truncates the tail of any oversized tool result with a generic
 * "…(truncated)…" marker — slicing the last skill mid-content with no signal
 * about which skill was cut. Now that there is no per-call skill count cap, a
 * single multi-skill load can hit that limit, so we stay under it and omit
 * whole skills with a named, actionable warning instead. If that runtime
 * constant changes, update this to match.
 */
const MAX_OUTPUT_CHARS = 92_000;

export type SkillChangeRoute =
  | { mode: "direct"; tool: "edit" | "project_skills_admin" }
  | { mode: "notes"; reason: "system-managed" | "edit-tool-unavailable" | "policy-unreadable" }
  | { mode: "owner" };

/**
 * Decide how this caller may persist a change to the resolved skill. Resolution
 * source alone is insufficient: project routed skills are mutable, bundled
 * routed skills are not, and the global directory can contain both bundled and
 * legacy operator-authored skills.
 */
export function classifySkillChangeRoute(params: {
  hit: ResolvedSkill;
  toolAllowlist: ReadonlySet<string> | null;
  bundledGlobal: boolean;
  sandbox: boolean;
  /**
   * False when the tool policy could not be read. Enforcement is unchanged --
   * an unreadable policy still grants nothing -- but the caller is told why so
   * it does not report a missing tool the agent may well have.
   */
  policyAvailable?: boolean;
}): SkillChangeRoute {
  const { hit, toolAllowlist, bundledGlobal, sandbox } = params;
  if (sandbox) return { mode: "owner" };

  const unavailable = params.policyAvailable === false ? "policy-unreadable" : "edit-tool-unavailable";
  const toolIsAvailable = (name: string) => toolAllowlist === null || toolAllowlist.has(name);
  if (hit.projectId) {
    return toolIsAvailable("project_skills_admin")
      ? { mode: "direct", tool: "project_skills_admin" }
      : { mode: "notes", reason: unavailable };
  }

  const fileBodyIsMutable =
    hit.source === "workspace" || hit.source === "custom" || (hit.source === "global" && !bundledGlobal);
  if (fileBodyIsMutable) {
    return toolIsAvailable("edit") ? { mode: "direct", tool: "edit" } : { mode: "notes", reason: unavailable };
  }

  return { mode: "notes", reason: "system-managed" };
}

function hasNotes(notes: SkillNoteSources | null): boolean {
  return Boolean(notes?.project?.trim() || notes?.user?.trim() || notes?.shared?.trim());
}

const SKILL_CHANGE_ELIGIBILITY =
  "Only reusable guidance that changes future use of this skill belongs in the skill or its notes, and a note has to pass both halves of the test: it relates to this skill, AND it is needed on every load of it. Relating to the skill is only half -- a note is prompt text every future load pays for, so knowledge that is not needed every time is a Memory Space save, found by search when it matters. Usage history stays in the task or session record.";

function formatChangeGuidance(
  name: string,
  route: SkillChangeRoute,
  notes: SkillNoteSources | null,
  preview: boolean,
  ownerProjectId?: string,
): string {
  const notesAttached = hasNotes(notes);
  // A project skill may belong to a parent project, and project_skills_admin
  // defaults to the chat's own, so the owner is always named.
  const tool =
    route.mode === "direct" && route.tool === "project_skills_admin" && ownerProjectId
      ? `\`project_skills_admin\` with \`project: "${ownerProjectId}"\``
      : route.mode === "direct"
        ? `\`${route.tool}\``
        : "";
  if (preview) {
    const review = notesAttached
      ? "Load the full skill first so you can review its body and attached notes before changing it."
      : "Load the full skill before changing it.";
    return route.mode === "direct"
      ? `Saving changes: this skill can be updated with ${tool} (load that exact tool if needed). ${SKILL_CHANGE_ELIGIBILITY} ${review}`
      : route.mode === "owner"
        ? `Saving changes: this sandbox must report changes with \`suggestion_record\`. ${SKILL_CHANGE_ELIGIBILITY} ${review}`
        : `Saving changes: write changes as notes with \`save_memory({ skill: "${name}", lesson: "..." })\`. ${SKILL_CHANGE_ELIGIBILITY} ${review}`;
  }

  if (route.mode === "direct") {
    const noteReview = notesAttached
      ? "Review every attached notes section first. Fold relevant guidance into the body, remove only notes made duplicate or outdated by this edit, and preserve unrelated notes."
      : "No attached notes need review.";
    return `Saving changes: write changes directly to this skill with ${tool} (load that exact tool if needed). ${SKILL_CHANGE_ELIGIBILITY} The edit is the save; do not add a note for the same change. ${noteReview}`;
  }
  if (route.mode === "owner") {
    const noteReview = notesAttached
      ? "Include relevant attached-note context and preserve unrelated notes."
      : "No notes are currently attached.";
    return `Saving changes: report the change to the owner with \`suggestion_record\`; this sandbox cannot edit the skill body or write skill notes. ${SKILL_CHANGE_ELIGIBILITY} ${noteReview}`;
  }
  const reason =
    route.reason === "system-managed"
      ? "This skill body is system-managed and must not be edited."
      : route.reason === "policy-unreadable"
        ? "This agent's tool policy could not be read, so its supported edit tool cannot be confirmed."
        : "This agent does not have the skill's supported edit tool.";
  const noteReview = notesAttached
    ? "Review every attached notes section first; update the correct note scope instead of duplicating or retaining outdated guidance, and preserve unrelated notes."
    : "No notes are currently attached.";
  return `Saving changes: write changes as notes with \`save_memory({ skill: "${name}", lesson: "..." })\`. ${SKILL_CHANGE_ELIGIBILITY} ${reason} ${noteReview}`;
}

function formatNotesSection(
  limitSkillNoteForLoad: LimitNote,
  name: string,
  heading: string,
  content: string,
  scope: "project" | "agent" | "shared",
  ownerOnly: boolean,
): string {
  const scopeArg = scope === "project" ? "" : `, scope: "${scope}"`;
  const label = scope === "project" ? "project" : scope === "agent" ? "agent-workspace" : "shared";
  const limited = limitSkillNoteForLoad(content);
  const warning = limited.truncated
    ? `> ⚠️ Skill notes truncated for this load [skill=${name}; scope=${scope}; sourceBytes=${limited.sourceBytes}; loadedBytes=${limited.loadedBytes}; omittedBytes=${limited.omittedBytes}; limitBytes=${limited.limitBytes}]. Showing the newest UTF-8-safe prefix only; the stored NOTES.md was not changed. Do not use this excerpt as full replacement text because that would delete the omitted tail.`
    : null;
  const upkeep = limited.truncated
    ? ownerOnly
      ? `_This excerpt is incomplete and the file cannot grow. Only the owner may obtain and review the complete ${label} notes before consolidating them; include any proposed correction in \`suggestion_record\`._`
      : `_This excerpt is incomplete and the file cannot grow. Obtain and review the complete ${label} NOTES.md before any bulk replacement, then consolidate it with \`save_memory({ skill: "${name}"${scopeArg}, notes: "<full distilled text>" })\`; do not replace it from this excerpt._`
    : ownerOnly
      ? `_Only the owner may clean these ${label} notes; include any proposed cleanup in \`suggestion_record\`._`
      : `_Clean only these ${label} notes with \`save_memory({ skill: "${name}"${scopeArg}, notes: "<full text to keep>" })\`; preserve unrelated entries._`;
  const lines = [`## ${heading}`, ""];
  if (warning) lines.push(warning, "");
  lines.push(limited.content.trim(), "", upkeep, "");
  return lines.join("\n");
}

function formatPreviewNotesLimitWarnings(
  limitSkillNoteForLoad: LimitNote,
  name: string,
  notes: SkillNoteSources | null,
): string {
  if (!notes) return "";
  const sources: Array<["project" | "agent" | "shared", string | null]> = [
    ["project", notes.project],
    ["agent", notes.user],
    ["shared", notes.shared],
  ];
  return sources
    .flatMap(([scope, content]) => {
      if (!content) return [];
      const limited: LimitedSkillNote = limitSkillNoteForLoad(content);
      if (!limited.truncated) return [];
      return [
        `> ⚠️ Attached skill notes exceed the full-load limit [skill=${name}; scope=${scope}; sourceBytes=${limited.sourceBytes}; limitBytes=${limited.limitBytes}]. Preview does not include note bodies; a full load will show a bounded excerpt.`,
      ];
    })
    .join("\n");
}

function formatHit(
  limitSkillNoteForLoad: LimitNote,
  name: string,
  hit: ResolvedSkill,
  content: string,
  notes: SkillNoteSources | null,
  changeRoute: SkillChangeRoute,
  workspaceDir: string | undefined,
): string {
  const head = `# Skill: ${name}\n${formatResolvedSkillSource(hit)}${formatStrayWorkspaceNote(hit, workspaceDir)}\n${formatChangeGuidance(name, changeRoute, notes, false, hit.projectId)}\n\n${content}`;
  // Attachment order is general -> specific (shared, agent, project) so the
  // most specific guidance reads last and wins conflicts in practice
  // (operator-pinned contract, private-repo/1p/plans/skills-resolution-rearchitecture/).
  const sections: string[] = [];
  if (notes?.shared) {
    sections.push(
      formatNotesSection(
        limitSkillNoteForLoad,
        name,
        "Skill notes from shared folder",
        notes.shared,
        "shared",
        changeRoute.mode === "owner",
      ),
    );
  }
  if (notes?.user) {
    sections.push(
      formatNotesSection(
        limitSkillNoteForLoad,
        name,
        "Skill notes from user's folder",
        notes.user,
        "agent",
        changeRoute.mode === "owner",
      ),
    );
  }
  if (notes?.project) {
    sections.push(
      formatNotesSection(
        limitSkillNoteForLoad,
        name,
        "Skill notes from project",
        notes.project,
        "project",
        changeRoute.mode === "owner",
      ),
    );
  }
  if (sections.length === 0) return head;
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${head}${sep}\n${sections.join("\n")}`;
}

function formatPreview(
  limitSkillNoteForLoad: LimitNote,
  name: string,
  hit: ResolvedSkill,
  content: string,
  notes: SkillNoteSources | null,
  changeRoute: SkillChangeRoute,
  workspaceDir: string | undefined,
): string {
  // Frontmatter (everything up to and including the closing `---`) + first ~10 body lines.
  const lines = content.split("\n");
  let bodyStart = 0;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        bodyStart = i + 1;
        break;
      }
    }
  }
  const frontmatter = lines.slice(0, bodyStart).join("\n");
  const bodyLines = lines
    .slice(bodyStart)
    .filter((l, i, arr) => l.trim() !== "" || (i > 0 && arr[i - 1].trim() !== ""));
  const previewBody = bodyLines.slice(0, 12).join("\n");
  const truncatedMarker =
    bodyLines.length > 12
      ? `\n\n_… preview truncated (${bodyLines.length - 12} more body lines; call skills_load without preview to see full). Skill is ${content.length.toLocaleString()} chars._`
      : "";
  const notesLimitWarnings = formatPreviewNotesLimitWarnings(limitSkillNoteForLoad, name, notes);
  const notesLimitSection = notesLimitWarnings ? `\n\n${notesLimitWarnings}` : "";
  return `# Skill: ${name} (preview)\n${formatResolvedSkillSource(hit)}${formatStrayWorkspaceNote(hit, workspaceDir)}\n${formatChangeGuidance(name, changeRoute, notes, true, hit.projectId)}${notesLimitSection}\n\n${frontmatter}\n\n${previewBody}${truncatedMarker}`;
}

function collectNames(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(params.skills)) {
    for (const n of params.skills) push(n);
  } else if (typeof params.skills === "string") {
    // tolerate `skills` passed as a string
    push(params.skills);
  }
  if (Array.isArray(params.skill)) {
    for (const n of params.skill) push(n);
  } else {
    push(params.skill);
  }
  return out;
}

function describeSuggestionLocation(s: SearchableSkill): string {
  return s.isProjectLocal ? `Project ${s.projectId ?? "current"} · ${s.projectLibrary ?? "skills"}` : `\`${s.path}\``;
}

/**
 * The miss report. It names the paths the load read, in order, so the reader
 * can see whether the skill sits in the wrong place or under the wrong name.
 * A search result carrying the requested name is reported as exactly that --
 * listed by search, not loadable from where it sits -- never as a "retry with
 * this exact name", which is the loop the report in #711 describes.
 */
function formatSuggestions(name: string, suggestions: SearchableSkill[], lookedIn: string[]): string {
  const lookedInBlock = lookedIn.length > 0 ? ["", "Looked in:", ...lookedIn.map((line) => `- ${line}`)] : [];
  const sameName = suggestions.filter((s) => s.name === name);
  const others = suggestions.filter((s) => s.name !== name);
  const sameNameBlock = sameName.flatMap((s) => [
    "",
    `\`skills_search\` lists **${s.name}** at ${describeSuggestionLocation(s)}, but no readable SKILL.md was found there for this load.`,
  ]);
  if (others.length === 0) {
    return [
      `## No skill matched "${name}"`,
      ...lookedInBlock,
      ...sameNameBlock,
      "",
      "No close matches. Try:",
      '- `skills_search` with a capability description (e.g. "send email", "design a form")',
      "- `skills_refresh` if you recently installed a skill",
      "- the `skill-catalogue` skill for discovery guidance",
    ].join("\n");
  }
  const lines = others.map((s) => {
    const src = s.isProjectLocal
      ? "project"
      : s.isWorkspaceLocal
        ? "workspace"
        : s.tier === "deferred"
          ? "global/deferred"
          : "global";
    const desc = s.description ? ` — ${s.description}` : "";
    return `- **${s.name}** [${src}]${desc}\n  ${describeSuggestionLocation(s)}`;
  });
  return [
    `## No skill matched "${name}"`,
    ...lookedInBlock,
    ...sameNameBlock,
    "",
    "Closest matches — retry with one of these exact names:",
    "",
    ...lines,
  ].join("\n");
}

/**
 * A workspace body outside `<workspace>/skills/` loads (the search walk found
 * it) but is not catalogued, so a `persistent` pin of it is not rebuilt into
 * the prompt on later turns. Say so on the source line rather than letting the
 * pin fail silently.
 */
function formatStrayWorkspaceNote(hit: ResolvedSkill, workspaceDir: string | undefined): string {
  if (hit.source !== "workspace" || !workspaceDir) return "";
  // Compare real paths: the catalogue reports a body under one name for the
  // config home (~/.1p) while the workspace dir can arrive under the other
  // (~/.1p), one directory on hosts that keep both names. A string
  // compare flagged every catalogued workspace skill there as stray.
  const skillsRoot = path.join(realPathOrResolve(workspaceDir), "skills") + path.sep;
  if (realPathOrResolve(hit.skillFile).startsWith(skillsRoot)) return "";
  return `\n_This skill sits outside \`${path.join(workspaceDir, "skills")}\`, so it is not catalogued: it loads on request but a \`persistent\` pin will not be rebuilt into the prompt on later turns. Move it under that folder to fix both._`;
}

function realPathOrResolve(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

export function createSkillsLoadTool(
  deps: SkillsLoadDeps,
  workspaceDir?: string,
  agentId?: string,
  registrationSessionKey?: string,
  opts?: { sandbox?: boolean },
) {
  const { limitSkillNoteForLoad, readSkillNoteSources, resolveEffectiveHintedSkills } = deps;
  const sandbox = opts?.sandbox === true;
  const agentRole = agentId ? (resolveAgentSkillRole(agentId) ?? undefined) : undefined;
  // Jailed agents resolve ONLY their own workspace skills; suggestions on a miss
  // are likewise limited to workspace-local skills (never the global catalogue).
  // An explicit load may rescue a workspace miss (see resolution.ts); the
  // walk it hands over is the one skills_search reports from.
  const resolveOne = (name: string, sessionKey: string) =>
    sandbox
      ? resolveWorkspaceSkill(name, workspaceDir, { workspaceRescue: discoverWorkspaceSkills })
      : resolveSkillWithContext(
          name,
          { sessionKey, workspaceDir, agentId },
          { workspaceRescue: discoverWorkspaceSkills },
        );
  /**
   * A shipped skill named by its id from before the rename (`easy-workspaces`,
   * `rider-router`) is loaded under the id it ships under now, when nothing
   * answers to the old one: task text, notes and skills written before the
   * rename name it so. A skill that still exists under the old id (an
   * operator's own copy) wins, so the old id is read as the new one only on a
   * miss.
   */
  const resolveRequested = async (requested: string, sessionKey: string) => {
    const hit = await resolveOne(requested, sessionKey);
    const current = normalizeLegacySkillId(requested);
    if (hit || current === requested) {
      return { name: requested, hit };
    }
    const currentHit = await resolveOne(current, sessionKey);
    if (!currentHit) {
      return { name: requested, hit };
    }
    logDebug("skills: skills_load named a shipped skill by its pre-rename id; read as the current id");
    return { name: current, hit: currentHit };
  };
  const lookedIn = (name: string, sessionKey: string) =>
    describeSkillLookup(name, { sessionKey, workspaceDir, agentId, sandbox });
  const suggest = async (name: string, limit: number, sessionKey: string): Promise<SearchableSkill[]> => {
    const hinted = agentId ? await resolveEffectiveHintedSkills(agentId, workspaceDir) : undefined;
    const resolutionContext = { sessionKey, workspaceDir, agentId, sandbox };
    for (const skillName of (await readScopeVisibility(projectSkillScope(resolutionContext))).hinted) {
      hinted?.add(skillName);
    }
    const results = await searchSkills(name, limit, workspaceDir, agentRole, hinted, resolutionContext);
    return sandbox ? results.filter((s) => s.isWorkspaceLocal === true) : results;
  };
  return {
    name: sandbox ? "sandbox_skills_load" : "skills_load",
    label: sandbox ? "Load Workspace Skill" : "Load Skill",
    description: sandbox
      ? "Load one or more of YOUR OWN workspace skills by exact name. Only skills in your workspace are available to you. Returns each skill's SKILL.md plus its NOTES.md in one merged result.\n\n" +
        "Pass `preview: true` for a cheap scan (frontmatter + first ~10 body lines). Pass `persistent: true` to keep a skill loaded for the rest of this session. Misses fall back to your workspace skills that came closest."
      : "Load one or more skills by exact name. Returns each skill's SKILL.md plus its NOTES.md in one merged result.\n\n" +
        "Pass `preview: true` to get only the frontmatter + first ~10 body lines of each skill — cheap scan to decide whether to load the full skill. Use this when you're not sure a skill is the right one.\n\n" +
        "Pass `persistent: true` to pin each loaded skill into the session's force-loaded set (rebuilt into the system prompt every turn, survives compaction).\n\n" +
        "Active-project skills take precedence over workspace, role, shared and bundled skills. Misses fall back to fuzzy-match suggestions.",
    parameters: {
      type: "object",
      properties: {
        skill: {
          type: "string",
          description: "Exact name of a single skill to load. For multiple, prefer `skills`.",
        },
        skills: {
          type: "array",
          items: { type: "string" },
          description: "Array of exact skill names to load in one call. Duplicate names are de-duplicated.",
        },
        preview: {
          type: "boolean",
          description:
            "When true, return only frontmatter + first ~10 body lines per skill. Cheap scan before committing to a full load.",
        },
        persistent: {
          type: "boolean",
          description:
            "When true, pins every loaded skill into the system prompt for the rest of this session. Ignored when preview:true.",
        },
      },
    },
    async execute(_id: string, params: Record<string, unknown>, ctx?: any) {
      const sessionKey = ctx?.sessionKey || registrationSessionKey || "";
      const preview = params.preview === true;
      const persistent = params.persistent === true && !preview;
      let names = collectNames(params);
      if (names.length === 0) {
        return "skills_load: error | provide `skill` (string) or `skills` (non-empty array of strings)";
      }
      const notSkillNames = names.filter((name) => !isSkillName(name));
      if (notSkillNames.length > 0) {
        return `skills_load: error | not a skill name: ${notSkillNames.join(", ")}. A skill name is one folder name, such as 'website-builder', never a path.`;
      }
      // nano-* skills are the base prompt itself (visibility.ts builds every
      // force-loaded nano skill into each turn), so loading one is a no-op:
      // named in the result, never a miss (operator ruling 2026-09-16).
      const baseLoaded = names.filter((name) => name.startsWith("nano-"));
      const skipNote = baseLoaded.length > 0 ? `skipped, base prompt loaded: ${baseLoaded.join(", ")}` : "";
      names = names.filter((name) => !name.startsWith("nano-"));
      if (names.length === 0) return skipNote;

      // Eligibility belongs to the resolved skill, not its name. Project skills,
      // agent-workspace skills, instance custom skills and legacy global skills
      // can each have a different supported writer for this caller.
      const policy =
        !sandbox && agentId
          ? await readAgentToolAllowlistDetailed(agentId)
          : { allowlist: null, policyAvailable: true };
      const toolAllowlist = policy.allowlist;
      const resolved = await Promise.all(
        names.map(async (requested) => {
          const { name, hit } = await resolveRequested(requested, sessionKey);
          if (!hit) return { name, hit: null as null };
          // Notes attach by skill NAME from the two notes homes, regardless of
          // which directory the SKILL.md resolved from. Jailed agents get only
          // their own workspace notes.
          const notes = await readSkillNoteSources(name, {
            workspaceDir,
            workspaceSkillDir: hit.source === "workspace" ? hit.dir : undefined,
            projectSkillDir: hit.projectId ? hit.dir : undefined,
            includeShared: !sandbox,
          });
          // Project note OVERLAY: project-scoped notes for a shared-skill
          // body. Attach additively alongside agent + shared notes (the
          // project-OWNED case above stays exclusive). Jailed agents never
          // see project overlays.
          if (!hit.projectId && !sandbox) {
            const overlay = await readScopeNoteOverlay(projectSkillScope({ sessionKey, workspaceDir, agentId }), name);
            if (overlay) notes.project = overlay;
          }
          const bundledGlobal =
            hit.source === "global" ? (await readCanonicalBundledSkill(name, deps.bundledRoots())) !== null : false;
          const changeRoute = classifySkillChangeRoute({
            hit,
            toolAllowlist,
            bundledGlobal,
            sandbox,
            policyAvailable: policy.policyAvailable,
          });
          return { name, hit, notes, changeRoute };
        }),
      );

      const hits = resolved.filter(
        (
          r,
        ): r is {
          name: string;
          hit: ResolvedSkill;
          notes: SkillNoteSources;
          changeRoute: SkillChangeRoute;
        } => r.hit !== null,
      );
      const misses = resolved.filter((r) => r.hit === null).map((r) => r.name);
      if (misses.length > 0) {
        // The reply below tells the model; this line tells the operator, in
        // the same shape as a force-load miss, so both are counted (#899).
        getTaggedLogger("skills").warn(
          { evt: "skill-load-miss", agent: agentId ?? "", missing: misses.join(","), source: "skills_load" },
          "skills_load found no skill by these names",
        );
      }

      // Persistent mode: pin every successful hit into SessionEntry.loadedSkills
      // so SKILL.md content is rebuilt into the system prompt on every future
      // turn (subsumes the old skills_promote tool). Skipped silently if no
      // sessionKey / agentId -- one-shot still works.
      const persistedNames: string[] = [];
      if (persistent && sessionKey && agentId) {
        for (const h of hits) {
          await loadSkill(agentId, sessionKey, h.name);
          persistedNames.push(h.name);
        }
      }
      const persistFooter =
        persistedNames.length > 0
          ? `\n\n---\n\n_Pinned for the rest of this session (${persistedNames.length} skill${persistedNames.length === 1 ? "" : "s"}): ${persistedNames.join(", ")}. Content rebuilt into the system prompt on every future turn._`
          : "";
      const persistFooterWithSkips = persistFooter + (skipNote ? `\n\n---\n\n_${skipNote}_` : "");

      // Single-skill backward-compatible shape: when caller asked for exactly
      // one name, return exactly what the old tool returned (no header, no
      // separator) -- agents that depended on the old format keep working.
      if (names.length === 1) {
        const only = resolved[0];
        if (only.hit) {
          const body = preview
            ? formatPreview(
                limitSkillNoteForLoad,
                only.name,
                only.hit,
                only.hit.content,
                only.notes ?? null,
                only.changeRoute,
                workspaceDir,
              )
            : formatHit(
                limitSkillNoteForLoad,
                only.name,
                only.hit,
                only.hit.content,
                only.notes ?? null,
                only.changeRoute,
                workspaceDir,
              );
          // A single skill can itself exceed the runtime tool-result limit. Warn
          // at the top (survives the runtime's tail-truncation) so the agent
          // knows the content below is cut rather than acting on a partial skill.
          const overBy = body.length - MAX_OUTPUT_CHARS;
          const warn =
            overBy > 0
              ? `> ⚠️ This skill is ${body.length.toLocaleString()} chars and exceeds the tool-result limit — the end (~${overBy.toLocaleString()} chars) will be truncated by the gateway. Use \`preview: true\` to scan it; if you need the full body, the skill is too large and should be split into smaller skills.\n\n`
              : "";
          return warn + body + persistFooterWithSkips;
        }
        const suggestions = await suggest(only.name, 8, sessionKey);
        // Single-miss legacy heading uses `#`, not `##`.
        const body = formatSuggestions(only.name, suggestions, lookedIn(only.name, sessionKey)).replace(/^## /, "# ");
        return body;
      }

      const sections: string[] = [];
      const omitted: string[] = [];
      if (hits.length > 0) {
        const modeTag = preview ? " (preview)" : "";
        // Budget-aware assembly. With no per-call skill cap, a multi-skill load
        // can exceed the runtime's blunt tool-result truncation, which would
        // slice the final skill mid-content. Include whole skills until the
        // budget is reached, then omit the rest with a named warning.
        let used = 3_000 + persistFooter.length + misses.length * 700; // headroom: summary, warning, separators, miss blocks
        const delivered: string[] = [];
        const deliveredNames: string[] = [];
        for (const h of hits) {
          const body = preview
            ? formatPreview(
                limitSkillNoteForLoad,
                h.name,
                h.hit,
                h.hit.content,
                h.notes ?? null,
                h.changeRoute,
                workspaceDir,
              )
            : formatHit(
                limitSkillNoteForLoad,
                h.name,
                h.hit,
                h.hit.content,
                h.notes ?? null,
                h.changeRoute,
                workspaceDir,
              );
          // Always deliver at least one skill; omit any further skill that would bust the budget.
          if (delivered.length > 0 && used + body.length > MAX_OUTPUT_CHARS) {
            omitted.push(h.name);
            continue;
          }
          used += body.length + 8; // ~ "\n\n---\n\n" separator
          delivered.push(body);
          deliveredNames.push(h.name);
        }

        // Warning first so it survives the runtime's tail-truncation of an oversized result.
        if (omitted.length > 0) {
          sections.push(
            `> ⚠️ Result too large — omitted ${omitted.length} skill(s) to stay under the tool-result limit: ${omitted.join(", ")}. Load them in a separate \`skills_load\` call (use \`preview: true\` to scan first).`,
          );
        }

        const suffix = [
          misses.length ? `missed: ${misses.join(", ")}` : "",
          omitted.length ? `omitted, too large: ${omitted.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("; ");
        const summary =
          deliveredNames.length === names.length
            ? `Loaded ${deliveredNames.length} skill(s)${modeTag}: ${deliveredNames.join(", ")}`
            : `Loaded ${deliveredNames.length}/${names.length} skill(s)${modeTag}: ${deliveredNames.join(", ")}${suffix ? ` (${suffix})` : ""}`;
        sections.push(`> ${summary}`);
        sections.push(...delivered);
      }

      if (misses.length > 0) {
        const missBlocks = await Promise.all(
          misses.map(async (name) =>
            formatSuggestions(name, await suggest(name, 6, sessionKey), lookedIn(name, sessionKey)),
          ),
        );
        if (hits.length === 0) {
          // All misses -- lead with a top-level heading so agents notice.
          sections.push(`# No skills matched: ${misses.join(", ")}`, ...missBlocks);
        } else {
          sections.push(...missBlocks);
        }
      }

      return sections.join("\n\n---\n\n") + persistFooterWithSkips;
    },
  };
}
