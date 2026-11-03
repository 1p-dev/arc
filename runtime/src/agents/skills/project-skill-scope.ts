/**
 * THE PROJECT SKILL SCOPE of an execution context: which projects' skill
 * libraries a chat, job or flow run reads, nearest first, and what each holds.
 *
 * Every consumer asks this module: the precedence chain's project leg, the
 * prompt build (force-loaded and hinted names), `skills_search`, the
 * `skills_load` suggestions and note overlay, the notes RPC, `context_search`,
 * the Flowdown lint catalogue, the native snapshot and the skills status. The
 * snapshot staleness key, the snapshot version and the catalog precedence take
 * the scope's key or ids rather than one project id, so a scope that grows a
 * layer changes this file and nothing else. `project-skill-scope.one-owner.test.ts`
 * fails when another module reads a project's skill list or visibility config
 * itself.
 *
 * Today a scope has at most one layer, the active project
 * (`resolveActiveProjectId`); sandboxed and passthrough contexts have none.
 * Operator ruling 2026-11-03, for when a project's ancestors join: an
 * inherited skill is searchable and loadable only, the nearest layer wins a
 * name, and only the active project's config force-loads or hints.
 *
 * A layer reads lazily and at most once, so a consumer pays only for what it
 * asks and a scope is built per call: the project and its library are live
 * state. Reads fail open, as every consumer always did: a deleted or
 * unreadable project gives an empty library and no config, never an error.
 * The chain's `failClosedOnProjectError` is the one exception, and it sits in
 * the chain, which reads bodies, not here.
 */

import {
  listProjectSkills,
  readProjectSkillNotesAt,
  readProjectSkillsConfig,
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
  /** Nearest first. Zero or one today: the active project. */
  readonly layers: readonly ProjectSkillLayer[];
  /** The layers' project ids, in the same order. */
  readonly ids: readonly string[];
  /**
   * Names the scope for caches (the session snapshot stamp). Undefined with no
   * layers; one project's key is its id, so stamps written before the scope
   * existed still match.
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

/** The project skill scope of this context. Reads nothing until a layer is asked. */
export function projectSkillScope(context: SkillResolutionContext): ProjectSkillScope {
  const active = resolveActiveProjectId(context);
  const ids = active ? [active] : [];
  return {
    layers: ids.map(readLayer),
    ids,
    key: ids.length > 0 ? ids.join(KEY_SEPARATOR) : undefined,
  };
}

/** Every searchable project skill in scope, nearest first; a nearer layer's name hides a farther one's. */
export async function readScopeSearchableSkills(scope: ProjectSkillScope): Promise<ProjectSkillMetadata[]> {
  const seen = new Set<string>();
  const skills: ProjectSkillMetadata[] = [];
  for (const layer of scope.layers) {
    for (const skill of await layer.searchable()) {
      if (seen.has(skill.name)) continue;
      seen.add(skill.name);
      skills.push(skill);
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
 * overlay applies is not ruled. A store fault throws, as it always has.
 */
export async function readScopeNoteOverlay(scope: ProjectSkillScope, skillName: string): Promise<string | null> {
  const active = scope.layers.at(0);
  if (!active) return null;
  const overlay = await readProjectSkillNotesAt({ projectId: active.projectId, library: "skills", name: skillName });
  return overlay.content?.trim() ? overlay.content : null;
}
