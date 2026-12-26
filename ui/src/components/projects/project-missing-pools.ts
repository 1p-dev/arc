/** A project's pools as saved or as drafted: its default pool, or null for none, and its allowed pools in their order. */
export type ProjectPools = { defaultPoolId: string | null; allowedPools: readonly string[] };

/** What a project's Account pools card says about pools that are set for it and aren't on this Arc. */
export type MissingProjectPools = {
  /** Saved allowed pools that aren't here: they keep a row, so they can be unticked. */
  allowed: string[];
  /** The notice on top, while a saved pool isn't here. */
  notice: { title: string; text: string } | null;
  /** What to do before the draft can be saved: the runtime refuses a list that names a missing pool. */
  toSave: string | null;
  /**
   * Who pays once the draft is saved, whenever saving takes a missing pool off. Also where the project's own pool stays
   * the same: a chat paused on the missing pool through its agent, or inherited, follows the project's pool from then on.
   * With no pool left, the line under the default pool says who pays (`project-pool-lines.ts`).
   */
  afterSave: string | null;
};

/** The pool the project's chats follow, as the runtime picks it: the default pool, else the first allowed one. */
function projectPoolOf(pools: ProjectPools): string | null {
  return pools.defaultPoolId ?? pools.allowedPools[0] ?? null;
}

function joinWithAnd(names: readonly string[]): string {
  return names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function missingProjectPools(params: {
  /** The pools on this Arc, their names by id. */
  poolNames: ReadonlyMap<string, string>;
  saved: ProjectPools;
  draft: ProjectPools;
}): MissingProjectPools {
  const { poolNames, saved, draft } = params;
  const isMissing = (poolId: string) => !poolNames.has(poolId);
  const allowed = saved.allowedPools.filter(isMissing);
  const savedMissing = new Set(allowed);
  if (saved.defaultPoolId !== null && isMissing(saved.defaultPoolId)) savedMissing.add(saved.defaultPoolId);

  const steps: string[] = [];
  if (draft.defaultPoolId !== null && isMissing(draft.defaultPoolId)) steps.push("choose another default pool");
  const ticked = draft.allowedPools.filter(isMissing);
  if (ticked.length > 0) steps.push(`untick ${joinWithAnd(ticked)}`);

  const next = projectPoolOf(draft);
  const takesMissingOff = savedMissing.size > 0 && steps.length === 0;

  return {
    allowed,
    notice:
      savedMissing.size === 0
        ? null
        : savedMissing.size === 1
          ? {
              title: "A pool set for this project isn't on this Arc",
              text: "Any chat that uses it is paused until it has another pool. Change this project's settings below, then save.",
            }
          : {
              title: "Some pools set for this project aren't on this Arc",
              text: "Any chat that uses one of them is paused until it has another pool. Change this project's settings below, then save.",
            },
    toSave: steps.length > 0 ? `To save, ${steps.join(", then ")}.` : null,
    afterSave: !takesMissingOff
      ? null
      : next !== null
        ? `After you save, chats that follow this project's pool use ${poolNames.get(next) ?? next}.`
        : "After you save, this project has no pool of its own.",
  };
}
