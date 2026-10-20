/**
 * Which workspace files a JAILED agent writes and can never read back.
 *
 * One name today, `SUGGESTIONS.md`: the append-only notebook `suggestion_record`
 * kept for the owner until suggestions became rows in `1p.db` (operator ruling,
 * 2026-10-20; `agents/sandbox/suggestions/store.ts`). Nothing writes it now; a
 * copy left in a workspace was imported once and stays hidden from the jail,
 * out of its upload and out of its content signature until it is gone. The
 * point was always that the agent's own words do not come back to it, so a
 * payload a customer talked it into writing cannot steer a later turn, or a
 * later customer's conversation.
 *
 * THE PROMPT ALREADY KNEW THIS AND THE TOOLS DID NOT. `defaultSandboxConfig()`
 * leaves the file out of the bootstrap allow-list on exactly this reasoning, and
 * the knowledge loader skips it -- but `read` and `sandbox_search` are anchored
 * to the same workspace, the fs bridge's listing is a plain `find . -type f`,
 * and the search tool has no denylist. Until 2026-09-20 the only thing standing
 * between a jailed agent and its own notebook was a sentence in a skill telling
 * it not to look, which is not a boundary, it is a request.
 *
 * WHY THE FACT LIVES HERE. The name had four homes -- the writer, the
 * workspace-write guard, the prompt config's comment, the sandbox doc -- and the
 * guard about to be built needs it in two more. A fifth hand-written copy is how
 * the next reader of this comment ends up with a guard that covers `read` and
 * not the listing. Consumers import; `agent-write-only-workspace-files.one-owner.test.ts`
 * fails when one spells it out again.
 *
 * THE DECISION IS ON THE RESOLVED PATH, NEVER ON WHAT THE MODEL TYPED.
 * `./SUGGESTIONS.md`, `a/../SUGGESTIONS.md`, the container-absolute spelling and
 * the host-absolute one all name the same bytes, so the predicate takes a path
 * that has already been through a resolver and looks only at its last segment.
 * The comparison is case-insensitive because a case-insensitive mount opens the
 * same file for `suggestions.md`, and on a case-sensitive one hiding a name that
 * does not exist costs nothing.
 *
 * IT IS A BASENAME RULE, NOT A ROOT-ONLY ONE, and that is deliberate. A jail has
 * two mount roots (its workspace and, when workspace access is `ro`/`none`, the
 * copy of the agent workspace), a root-anchored rule has to know which root it
 * is measuring against, and a guard that has to be told the roots is a guard
 * that gets the second one wrong. Nothing else in a workspace is called this.
 */

/** The jailed agent's old notebook, which `suggestion_record` no longer writes. */
export const AGENT_SUGGESTIONS_FILE = "SUGGESTIONS.md";

/** Every workspace file a jailed agent may write and must not read back. */
export const AGENT_WRITE_ONLY_WORKSPACE_FILES = [AGENT_SUGGESTIONS_FILE] as const;

const WRITE_ONLY_BASENAMES: ReadonlySet<string> = new Set(
  AGENT_WRITE_ONLY_WORKSPACE_FILES.map((name) => name.toLowerCase()),
);

/**
 * Is this RESOLVED path one of the agent-write-only workspace files?
 *
 * Takes a path a resolver has already normalised -- a bridge's container path,
 * a realpath, a listing entry relative to the root it was listed from. Both
 * separators are accepted because a Windows checkout resolves to backslashes
 * and the same bytes are still the same file.
 */
export function isAgentWriteOnlyWorkspaceFile(resolvedPath: string | null | undefined): boolean {
  if (typeof resolvedPath !== "string") {
    return false;
  }
  const normalised = resolvedPath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalised) {
    return false;
  }
  const basename = normalised.slice(normalised.lastIndexOf("/") + 1);
  return WRITE_ONLY_BASENAMES.has(basename.toLowerCase());
}
