/**
 * A skill's body with its notes attached: the part of `skills_load` that
 * `context_search` also does when it inlines a skill
 * (private-repo/1p/plans/hydrated-context-search/sections/03-what-the-session-has.md).
 *
 * One implementation of what the notes are and how they read: the three homes
 * (`readAttachedNotes`), the sections under their headings with the load
 * limit and its truncation warning (`formatNotesSection`,
 * `formatAttachedNotes`), and the body a search inlines (`formatSkillBody`).
 * `skills_load` (load.ts) calls the first three for its own, longer, output,
 * so the notes a search attaches are the notes the tool attaches.
 */

import { stripFrontmatter } from "../../prompt/file-blocks.js";
import { formatResolvedSkillSource } from "../output.js";
import { projectSkillScope, readScopeNoteOverlay } from "../project-skill-scope.js";
import type { ResolvedSkill } from "../resolution.js";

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

/** The note limiter, threaded to the formatters that render an excerpt. */
export type LimitNote = (content: string, limitBytes?: number) => LimitedSkillNote;

export type ReadSkillNoteSources = (
  skillName: string,
  opts?: {
    workspaceDir?: string;
    workspaceSkillDir?: string;
    projectSkillDir?: string;
    includeShared?: boolean;
  },
) => Promise<SkillNoteSources>;

/** The caller a skill's notes are read for. */
export type SkillNotesCaller = {
  sessionKey: string;
  workspaceDir?: string;
  agentId?: string;
  /** A jailed agent reads only its own workspace notes. */
  sandbox: boolean;
};

/**
 * The notes that attach to a resolved skill. They attach by skill NAME from
 * the two notes homes, regardless of which directory the SKILL.md resolved
 * from; jailed agents get only their own workspace notes. A project-owned
 * body keeps its notes in its own bundle. A shared-skill body also takes the
 * project's note OVERLAY, additively beside the agent and shared notes; jailed
 * agents never see overlays.
 */
export async function readAttachedNotes(
  readSkillNoteSources: ReadSkillNoteSources,
  name: string,
  hit: ResolvedSkill,
  caller: SkillNotesCaller,
): Promise<SkillNoteSources> {
  const notes = await readSkillNoteSources(name, {
    workspaceDir: caller.workspaceDir,
    workspaceSkillDir: hit.source === "workspace" ? hit.dir : undefined,
    projectSkillDir: hit.projectId ? hit.dir : undefined,
    includeShared: !caller.sandbox,
  });
  if (!hit.projectId && !caller.sandbox) {
    const overlay = await readScopeNoteOverlay(
      projectSkillScope({
        sessionKey: caller.sessionKey,
        workspaceDir: caller.workspaceDir,
        agentId: caller.agentId,
      }),
      name,
    );
    if (overlay) {
      notes.project = overlay;
    }
  }
  return notes;
}

export function formatNotesSection(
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
  if (warning) {
    lines.push(warning, "");
  }
  lines.push(limited.content.trim(), "", upkeep, "");
  return lines.join("\n");
}

/**
 * The attached notes as sections. Attachment order is general -> specific
 * (shared, agent, project) so the most specific guidance reads last and wins
 * conflicts in practice (operator-pinned contract,
 * private-repo/1p/plans/skills-resolution-rearchitecture/).
 */
export function formatAttachedNotes(
  limitSkillNoteForLoad: LimitNote,
  name: string,
  notes: SkillNoteSources | null,
  ownerOnly: boolean,
): string[] {
  const sections: string[] = [];
  if (notes?.shared) {
    sections.push(
      formatNotesSection(
        limitSkillNoteForLoad,
        name,
        "Skill notes from shared folder",
        notes.shared,
        "shared",
        ownerOnly,
      ),
    );
  }
  if (notes?.user) {
    sections.push(
      formatNotesSection(limitSkillNoteForLoad, name, "Skill notes from user's folder", notes.user, "agent", ownerOnly),
    );
  }
  if (notes?.project) {
    sections.push(
      formatNotesSection(limitSkillNoteForLoad, name, "Skill notes from project", notes.project, "project", ownerOnly),
    );
  }
  return sections;
}

/** The head followed by the notes sections, or the head alone when none attach. */
export function appendNoteSections(head: string, content: string, sections: readonly string[]): string {
  if (sections.length === 0) {
    return head;
  }
  const sep = content.endsWith("\n") ? "" : "\n";
  return `${head}${sep}\n${sections.join("\n")}`;
}

/**
 * A skill's text as every route sends it: the search's inline, a tool's guide
 * and `skills_load`. Its source line, the body without its frontmatter, then
 * the attached notes under their sections with the same load limit.
 *
 * `skills_load` adds its heading and, through `afterSource`, how this caller
 * may save a change; the search and a guide leave that out, since it is for an
 * agent about to edit the skill, which loads it for that. A caller that may
 * edit the file itself (`keepFrontmatter`) gets the file whole, frontmatter
 * included, so the edit round-trips. `ownerOnly` is a sandboxed caller, whose
 * notes upkeep goes to the owner.
 */
export function formatSkillBody(params: {
  limitSkillNoteForLoad: LimitNote;
  name: string;
  hit: ResolvedSkill;
  notes: SkillNoteSources | null;
  afterSource?: string;
  keepFrontmatter?: boolean;
  ownerOnly?: boolean;
  /** Leave out the source line, for a reader that cannot open the file it names (a harness on a paired computer). */
  omitSource?: boolean;
}): string {
  const { limitSkillNoteForLoad, name, hit, notes } = params;
  const body = params.keepFrontmatter ? hit.content : stripFrontmatter(hit.content);
  const source = params.omitSource ? "" : `${formatResolvedSkillSource(hit)}${params.afterSource ?? ""}\n\n`;
  const head = `${source}${body}`;
  return appendNoteSections(
    head,
    body,
    formatAttachedNotes(limitSkillNoteForLoad, name, notes, params.ownerOnly ?? false),
  );
}
