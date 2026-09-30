/**
 * The skill names an agent's registration declares: the `skills` allow-list in
 * its agent.json and the `preloadSkills` in its profile.json.
 *
 * A declared name is worth persisting only when a load for it finds a body.
 * Provisioning used to derive `job-worker-<domain>` for every domain and write
 * it unchecked, but only a handful of domains ship a specialised variant; every
 * other agent carried a name no source holds, and learned of the gap from a
 * `No skills matched` reply in the middle of its work (#899). So the name for a
 * domain is the specialised variant when one resolves and the base contract
 * when none does, and a name a caller hands in is checked before anything is
 * written.
 *
 * Whether a name resolves is the caller's question to answer, passed in as a
 * predicate: provisioning asks the runtime's load-time resolver, and the boot
 * migration, which runs before the skill catalogue exists, asks the disk.
 */

/** The worker contract every internal worker loads; the fallback for any domain. */
export const JOB_WORKER_SKILL = "job-worker";

/** Prefix of the specialised job-worker variants (`job-worker-code`, ...). */
export const JOB_WORKER_VARIANT_PREFIX = `${JOB_WORKER_SKILL}-`;

/** Answers whether a load for this skill name would find a body. */
export type SkillNameResolves = (name: string) => boolean | Promise<boolean>;

/** True for a derived `job-worker-<domain>` name. */
export function isJobWorkerVariant(name: string): boolean {
  return name.startsWith(JOB_WORKER_VARIANT_PREFIX) && name.length > JOB_WORKER_VARIANT_PREFIX.length;
}

/**
 * The job-worker skill for a domain: `job-worker-<domain>` when that variant
 * resolves, otherwise the base `job-worker`. Never a name that does not exist.
 */
export async function jobWorkerSkillForDomain(
  domain: string | undefined,
  resolves: SkillNameResolves,
): Promise<string> {
  const trimmed = (domain ?? "").trim().toLowerCase();
  if (!trimmed) {
    return JOB_WORKER_SKILL;
  }
  const variant = `${JOB_WORKER_VARIANT_PREFIX}${trimmed}`;
  return (await resolves(variant)) ? variant : JOB_WORKER_SKILL;
}

/** The names that do not resolve, each once, in the order given. */
export async function unresolvedSkillNames(names: readonly string[], resolves: SkillNameResolves): Promise<string[]> {
  const unresolved: string[] = [];
  for (const name of new Set(names)) {
    if (!(await resolves(name))) {
      unresolved.push(name);
    }
  }
  return unresolved;
}

/** First occurrence wins; order is otherwise kept. */
export function dedupeSkillNames(names: readonly string[]): string[] {
  return [...new Set(names)];
}
