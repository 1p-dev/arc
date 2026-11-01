/**
 * The project tree's refusals (planning/projects/project-parents.md C6). Each
 * is thrown as an `Error` whose message is the bare code, the way the project
 * store has always thrown, so `toThrow("project_parent_cycle")` and every
 * caller that reads `error.message` keep working. It also carries a sentence
 * an operator can read, and for `project_has_children` the children it is
 * waiting for, which the RPC boundary and `project_admin` hand back with the
 * code (`projectRefusalAnswer`).
 */
export const PROJECT_TREE_REFUSAL_CODES = [
  "project_parent_invalid",
  "project_parent_cycle",
  "project_parent_too_deep",
  "project_parent_default_project",
  "project_has_children",
] as const;

export type ProjectRefusalCode = (typeof PROJECT_TREE_REFUSAL_CODES)[number];

export type ProjectRefusalDetails = Readonly<Record<string, unknown>>;

export class ProjectRefusal extends Error {
  readonly code: ProjectRefusalCode;
  readonly sentence: string;
  readonly details: ProjectRefusalDetails;

  constructor(code: ProjectRefusalCode, sentence: string, details: ProjectRefusalDetails = {}) {
    super(code);
    this.name = "ProjectRefusal";
    this.code = code;
    this.sentence = sentence;
    this.details = details;
  }
}

export function isProjectRefusalCode(value: unknown): value is ProjectRefusalCode {
  return typeof value === "string" && (PROJECT_TREE_REFUSAL_CODES as readonly string[]).includes(value);
}

export type ProjectRefusalAnswer = { error: ProjectRefusalCode; message: string } & Record<string, unknown>;

/**
 * The code, the sentence and any details of a tree refusal, or null for any
 * other error. Read by shape rather than `instanceof`, because the plugin
 * loader can evaluate this module a second time in its own graph.
 */
export function projectRefusalAnswer(error: unknown): ProjectRefusalAnswer | null {
  if (!(error instanceof Error)) {
    return null;
  }
  const code = error.message;
  if (!isProjectRefusalCode(code)) {
    return null;
  }
  const { sentence, details } = error as Error & { sentence?: unknown; details?: unknown };
  const extra = details && typeof details === "object" && !Array.isArray(details) ? details : {};
  return { ...extra, error: code, message: typeof sentence === "string" && sentence ? sentence : code };
}

/** A parent that is malformed or names no project. */
export function projectParentInvalid(): ProjectRefusal {
  return new ProjectRefusal("project_parent_invalid", "The parent project was not found.");
}
