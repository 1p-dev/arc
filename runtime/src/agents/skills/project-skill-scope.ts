/**
 * THE PROJECT SKILL SCOPE of an execution context: which projects' skill
 * libraries a chat, job or flow run reads, nearest first, and what each holds.
 *
 * Every consumer asks this module: the precedence chain's project leg, the
 * prompt build (force-loaded and hinted names), `skills_search`, the
 * `skills_load` suggestions and note overlay, the notes RPC, `context_search`,
 * the Flowdown lint catalogue, the native snapshot, the skills status and the
 * `project_skills` listing. The snapshot staleness key, the snapshot version
 * and the catalog precedence take the scope's key or ids rather than one
 * project id. `project-skill-scope.one-owner.test.ts` fails when another
 * module reads a project's skill list or visibility config itself.
 *
 * The layers are the active project (`resolveActiveProjectId`) and then every
 * level above it (`listProjectAncestors`, the tree's one owner), so a
 * sub-project gets the project skills of its parent and grandparent. Nothing
 * passes up or sideways, Default Project is never in a tree, and sandboxed and
 * passthrough contexts have no layers. Operator ruling 2026-11-03: an
 * inherited skill is searchable and loadable only, the nearest layer wins a
 * name, and only the active project's config force-loads or hints. It is a
 * convenience, not a privacy wall.
 *
 * A layer reads lazily and at most once, so a consumer pays only for what it
 * asks and a scope is built per call: the project, its place in the tree and
 * its library are live state. Reads fail open, as every consumer always did:
 * a deleted or unreadable project gives an empty library and no config, and an
 * unreadable tree gives the active project alone, never an error. The chain's
 * `failClosedOnProjectError` is the one exception, and it sits in the chain,
 * which reads bodies, not here.
 */

import { listProjectAncestors } from "../../projects/ancestry.js";
import {
  isProjectSkillName,
  isProtectedProjectSkillName,
  listProjectSkills,
  readProjectSkillNotesAt,
  readProjectSkillsConfig,
  resolveProjectSkillLibraryRoot,
  type ProjectSkillMetadata,
  type ProjectSkillsConfig,
} from "../../projects/skills-store.js";
import { resolveActiveProjectId, type SkillResolutionContext } from "./resolution-context.js";

/** One project's skill libraries, read on demand. */
export interface ProjectSkillLayer {
  readonly projectId: string;
  /** The `skills` library: searchable, force-loadable, hintable. Empty when unreadable. */
  searchable(): Promise<readonly ProjectSkillMetadata[]>;
  /** The routed `skill-data` library: loadable by exact name, never searched. Empty when unreadable. */
  routed(): Promise<readonly ProjectSkillMetadata[]>;
  /** The visibility config (`skills-config.json`); null when it cannot be read. */
  config(): Promise<ProjectSkillsConfig | null>;
}

export interface ProjectSkillScope {
  /** Nearest first: the active project, then its parent and grandparent. */
  readonly layers: readonly ProjectSkillLayer[];
  /** The layers' project ids, in the same order. */
  readonly ids: readonly string[];
  /**
   * Names the scope for caches (the session snapshot stamp): the ids joined
   * nearest first, so re-parenting changes it. Undefined with no layers; a
   * project with no levels above keys by its id alone, so stamps written
   * before the scope existed still match.
   */
  readonly key: string | undefined;
}

export const NO_PROJECT_SKILL_SCOPE: ProjectSkillScope = Object.freeze({ layers: [], ids: [], key: undefined });

/** Project ids cannot contain it (`skills-store.ts` PROJECT_ID_PATTERN). */
const KEY_SEPARATOR = ">";

function readLayer(projectId: string): ProjectSkillLayer {
  let listing: Promise<readonly ProjectSkillMetadata[]> | undefined;
  let config: Promise<ProjectSkillsConfig | null> | undefined;
  const library = async (name: ProjectSkillMetadata["library"]) => {
    listing ??= listProjectSkills(projectId).catch(() => []);
    return (await listing).filter((skill) => skill.library === name);
  };
  return {
    projectId,
    searchable: () => library("skills"),
    routed: () => library("skill-data"),
    config: () => (config ??= readProjectSkillsConfig(projectId).catch(() => null)),
  };
}

/** The active project, then every level above it, nearest first. */
function scopeProjectIds(active: string): string[] {
  try {
    return [active, ...listProjectAncestors(active).map((ancestor) => ancestor.id)];
  } catch {
    return [active];
  }
}

/** The project skill scope of this context. Reads nothing until a layer is asked. */
export function projectSkillScope(context: SkillResolutionContext): ProjectSkillScope {
  const active = resolveActiveProjectId(context);
  const ids = active ? scopeProjectIds(active) : [];
  return {
    layers: ids.map(readLayer),
    ids,
    key: ids.length > 0 ? ids.join(KEY_SEPARATOR) : undefined,
  };
}

/** One layer's searchable library root, as the native skill builder reads it. */
export type ProjectSkillLibraryDir = { projectId: string; dir: string };

/**
 * Every layer's searchable library root, nearest first, for the native skill
 * builder, or null when one of them cannot be resolved. All or nothing, so a
 * snapshot stamped with the scope's key has read every library the key names.
 */
export function resolveScopeSkillLibraryDirs(scope: ProjectSkillScope): ProjectSkillLibraryDir[] | null {
  try {
    return scope.layers.map(({ projectId }) => ({
      projectId,
      dir: resolveProjectSkillLibraryRoot(projectId, "skills"),
    }));
  } catch {
    return null;
  }
}

/**
 * Every searchable project skill in scope, nearest first. A nearer layer's name
 * hides a farther one's, whichever library holds it, because that is the body
 * a load by name resolves (the chain's project leg).
 */
export async function readScopeSearchableSkills(scope: ProjectSkillScope): Promise<ProjectSkillMetadata[]> {
  const nearer = new Set<string>();
  const skills: ProjectSkillMetadata[] = [];
  // The levels are read together and taken nearest first.
  const layers = await Promise.all(scope.layers.map((layer) => Promise.all([layer.searchable(), layer.routed()])));
  for (const [searchable, routed] of layers) {
    skills.push(...searchable.filter((skill) => !nearer.has(skill.name)));
    for (const skill of [...searchable, ...routed]) {
      nearer.add(skill.name);
    }
  }
  return skills;
}

/** Every project skill name in scope, searchable and routed: what a Flowdown `RUN SKILL` may name. */
export async function readScopeSkillNames(scope: ProjectSkillScope): Promise<string[]> {
  const names = await Promise.all(
    scope.layers.map(async (layer) => [...(await layer.searchable()), ...(await layer.routed())].map((s) => s.name)),
  );
  return names.flat();
}

/** A skill a level above the active project owns, as it acts in the active project. */
export type InheritedProjectSkill = ProjectSkillMetadata & {
  /** The nearer project whose same-named skill a load resolves instead; absent when this one wins. */
  shadowedBy?: string;
};

/**
 * The skills the active project inherits, nearest level first, each with its
 * owner's id. Its visibility is the one it has here, `search` or `routed`,
 * whatever its owner marks it: only the active project's config force-loads or
 * hints (see the ruling above).
 */
export async function readScopeInheritedSkills(scope: ProjectSkillScope): Promise<InheritedProjectSkill[]> {
  const nearest = new Map<string, string>();
  const inherited: InheritedProjectSkill[] = [];
  for (const [depth, layer] of scope.layers.entries()) {
    const skills = [...(await layer.searchable()), ...(await layer.routed())];
    if (depth > 0) {
      for (const skill of skills) {
        const shadowedBy = nearest.get(skill.name);
        const visibility = skill.library === "skills" ? "search" : "routed";
        inherited.push({ ...skill, visibility, ...(shadowedBy ? { shadowedBy } : {}) });
      }
    }
    for (const skill of skills) {
      if (!nearest.has(skill.name)) {
        nearest.set(skill.name, layer.projectId);
      }
    }
  }
  return inherited;
}

/** What the scope adds to the prompt: the active project's config alone (see the ruling above). */
export async function readScopeVisibility(
  scope: ProjectSkillScope,
): Promise<{ forceLoaded: string[]; hinted: string[] }> {
  const config = await scope.layers.at(0)?.config();
  return { forceLoaded: config?.forceLoaded ?? [], hinted: config?.hinted ?? [] };
}

/**
 * The project's notes for a skill whose body is not a project's own (the note
 * overlay), or null. The active project's alone: whether an ancestor's
 * overlay applies is not ruled. A store fault throws, as it always has; a
 * name no project skill can have (a workspace skill named `Synthesize`, or a
 * protected one such as `nano-boundaries`) has no overlay, so it reads as none
 * rather than as a fault that fails the load.
 */
export async function readScopeNoteOverlay(scope: ProjectSkillScope, skillName: string): Promise<string | null> {
  const active = scope.layers.at(0);
  if (!active || !isProjectSkillName(skillName) || isProtectedProjectSkillName(skillName)) {
    return null;
  }
  const overlay = await readProjectSkillNotesAt({ projectId: active.projectId, library: "skills", name: skillName });
  return overlay.content?.trim() ? overlay.content : null;
}
