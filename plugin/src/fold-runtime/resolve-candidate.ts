import type { FoldClient, FoldProject } from "../tools/fold-client.js";

/**
 * Why a Fold index row is in the state it is.
 *
 * `stale_binding` is the only one that accompanies `available: true`: the stored
 * identifier no longer resolves but the source's own slug does, so the row works
 * and the binding needs repairing. The rest explain an unavailable row, and the
 * distinction between them is the point -- a Fold outage must never be
 * indistinguishable from every project having been deleted.
 */
export type FoldRuntimeReason =
  | "stale_binding"
  | "project_missing"
  | "auth_failed"
  | "endpoint_unavailable"
  | "unknown";

export type ResolvedCandidate = {
  project: FoldProject | null;
  available: boolean;
  reason: FoldRuntimeReason | null;
  /** The stored identifier that stopped resolving, kept so the row is actionable. */
  staleRef: string | null;
};

/** Read an HTTP status off a thrown Fold error without an `instanceof` check.
 *  The plugin can be loaded through more than one module graph, which makes
 *  `instanceof` unreliable across copies of the same class; the shape is not. */
function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

/**
 * Note on `project_missing`: it means the project did not resolve *for this
 * endpoint's credentials*, which is not quite the same as deleted. Fold answers
 * 404 both for a project that no longer exists and for one this token cannot
 * see, so a binding whose project was moved to another owner or group lands here
 * too. Distinguishing them needs Fold to separate "gone" from "not yours".
 */
export function classifyFoldError(error: unknown): FoldRuntimeReason {
  const status = statusOf(error);
  if (status === null) return "endpoint_unavailable";
  if (status === 404) return "project_missing";
  if (status === 401 || status === 403) return "auth_failed";
  if (status >= 500) return "endpoint_unavailable";
  return "unknown";
}

/**
 * Resolve one binding to its Fold project, preferring the stored identifier and
 * falling back to the slug the same source declared.
 *
 * The fallback is deliberately narrow: the only slug ever tried is the one that
 * arrived with the identifier that missed. Resolving a slug looked up anywhere
 * else would turn a dead binding, which fails closed, into a binding pointing at
 * somebody else's project, which fails open -- and project scope is a privacy
 * boundary here, so that trade is never worth making.
 */
export async function resolveCandidateProject(params: {
  client: FoldClient | null;
  projectRef: string;
  fallbackSlug?: string | null;
}): Promise<ResolvedCandidate> {
  const { client, projectRef } = params;
  if (!client) {
    return { project: null, available: false, reason: "endpoint_unavailable", staleRef: null };
  }

  try {
    const project = await client.getProject(projectRef);
    return { project, available: true, reason: null, staleRef: null };
  } catch (error) {
    const reason = classifyFoldError(error);
    const slug = params.fallbackSlug?.trim();

    // Only a missing project is worth a second look. An auth failure or an
    // outage would fail the same way for the slug, and retrying would just
    // double the load on an endpoint already in trouble.
    if (reason !== "project_missing" || !slug || slug === projectRef) {
      return { project: null, available: false, reason, staleRef: null };
    }

    try {
      const project = await client.getProject(slug);
      return { project, available: true, reason: "stale_binding", staleRef: projectRef };
    } catch (fallbackError) {
      return {
        project: null,
        available: false,
        reason: classifyFoldError(fallbackError),
        staleRef: null,
      };
    }
  }
}

/**
 * Whether the content a binding indexes still exists on this box.
 *
 * Fold answers 404 both for a project that is gone and for one these credentials
 * cannot see, so `project_missing` alone cannot tell an abandoned binding from a
 * live one that lost its index. This is the local evidence Fold cannot give: a
 * dead binding whose root is also gone is orphaned debris, while a dead binding
 * whose root still holds content is real content that has gone unsearchable, and
 * only the second kind needs a person.
 *
 * Null means "not applicable, do not judge on this": a remote-backed project has
 * no local root, and a source with no rootPath tells us nothing either way.
 * Deliberately not checked for remote providers -- a rootPath on a stalled
 * network mount would block the whole inventory on an existence check.
 */
export function resolveRootPresence(
  source: { provider?: string | null; rootPath?: string | null },
  exists: (path: string) => boolean,
): boolean | null {
  if (source.provider && source.provider !== "local") return null;
  const root = source.rootPath?.trim();
  if (!root) return null;
  try {
    return exists(root);
  } catch {
    // An unreadable root is not evidence of absence.
    return null;
  }
}
