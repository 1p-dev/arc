/**
 * Skill catalog types -- the single source of truth for every skill the
 * runtime can see, across all sources, including note homes.
 *
 * Design contract (private-repo/1p/plans/skills-resolution-rearchitecture/PLAN.md):
 * consumers resolve skills by catalog lookup only; directory traversal
 * happens at index time, never on the turn path.
 */

/** Where a skill body lives. Order here is NOT precedence; see precedence.ts. */
export type SkillSourceKind =
  | "bundled" // shipped universal dir (synced at deploy, overwritten each roll)
  | "role" // shipped per-role dir (skills-main / skills-sandbox / skills-worker)
  | "child" // shipped skill-data children (search-hidden, load-only)
  | "custom" // instance-shared operator/agent-authored dir (survives deploys)
  | "workspace" // one agent's own <workspace>/skills dir
  | "project"; // a project-owned bundle (skills or skill-data library)

export interface SkillSourceRef {
  kind: SkillSourceKind;
  /** For kind "role": main | sandbox | worker (open set by design). */
  role?: string;
  /** For kind "workspace": the owning agent id. */
  agentId?: string;
  /** For kind "project". */
  projectId?: string;
  /** For kind "project": which library the bundle sits in. */
  library?: "skills" | "skill-data";
}

/** One skill body known to the catalog. */
export interface CatalogEntry {
  name: string;
  source: SkillSourceRef;
  /** Absolute path of the SKILL.md, resolved through the central path helpers. */
  skillFile: string;
  /** Absolute skill directory (parent of skillFile). */
  dir: string;
  description: string;
  emoji?: string;
  tags: string[];
  tier?: string;
  /** Set for children routed by a parent skill; children never appear in search. */
  parent?: string;
  /**
   * The full parsed frontmatter map, verbatim. Downstream consumers (the
   * embedded runner's SkillEntry, install/eligibility metadata, invocation
   * policy) need fields the projection above does not carry; storing the map
   * at scan time keeps every later consumer a pure transform.
   */
  frontmatter: Record<string, string>;
  /** Stat integrity at scan time; content reads stat-revalidate independently. */
  mtimeMs: number;
  size: number;
}

/** A NOTES.md home known to the catalog (existence + stat; content read lazily). */
export interface NoteHome {
  path: string;
  mtimeMs: number;
  size: number;
}

/** Scan result for one source root. */
export interface SourceScan {
  entries: CatalogEntry[];
  /**
   * NOTES.md homes found under this root keyed by skill name. Present even
   * when the same dir has no SKILL.md: notes for a shipped skill live in the
   * custom dir (shared home) or a workspace dir without a local body.
   */
  noteHomes: Map<string, NoteHome>;
  /** Signature over every (name, SKILL.md stat, NOTES.md stat) under the root. */
  signature: string;
  /** True when any child failed to stat, resolve, or read; keeps the source dirty for the next sweep. */
  incomplete?: boolean;
}

/** Stable identity of one registered source root. */
export interface SourceId {
  key: string; // e.g. "bundled", "role:main", "workspace:blake", "project:<id>:skills"
  ref: SkillSourceRef;
  rootDir: string;
}

/** Persisted snapshot shape (state dir, JSON). */
export interface CatalogSnapshotFile {
  version: 1;
  savedAtMs: number;
  sources: Record<
    string,
    {
      rootDir: string;
      ref: SkillSourceRef;
      signature: string;
      entries: CatalogEntry[];
      noteHomes: Record<string, NoteHome>;
    }
  >;
}

/** Context for a resolution: which agent asks, and which projects are in scope. */
export interface ResolveContext {
  agentId?: string;
  /** The project skill scope's ids, nearest first (`ProjectSkillScope.ids`). */
  projectIds?: readonly string[];
}
