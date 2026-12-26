import type { CoderEffectivePool, HarnessCoderOverviewRow } from "./harnessManager";
import type { HarnessSettingsFault } from "./harnessPool";

/**
 * The coders overview says only that a harness's pool can't be read. These add what is wrong with that harness's saved
 * settings, so Coders can say what to do. The reason takes a read of its own, which the list never waits for.
 */

/** The harness's own pool pays for this coder, and the runtime couldn't read which pool that is. */
function harnessPoolUnread(pool: CoderEffectivePool | undefined): boolean {
  return pool?.unreadable === true && pool.source === "harness";
}

/** The harnesses to ask for a reason. */
export function harnessesWithoutReason(coders: readonly HarnessCoderOverviewRow[]): string[] {
  const unread = coders.filter((coder) =>
    [coder.effectivePool, ...Object.values(coder.effectivePoolByProject ?? {})].some(harnessPoolUnread),
  );
  return [...new Set(unread.map((coder) => coder.harnessId))];
}

/** The coders with the reasons known now; one that is no longer known is taken off again. */
export function withSettingsFaults(
  coders: readonly HarnessCoderOverviewRow[],
  faults: ReadonlyMap<string, HarnessSettingsFault>,
): HarnessCoderOverviewRow[] {
  return coders.map((coder) => {
    const settingsFault = faults.get(coder.harnessId);
    const mark = (pool: CoderEffectivePool): CoderEffectivePool =>
      harnessPoolUnread(pool) ? { ...pool, settingsFault } : pool;
    return {
      ...coder,
      ...(coder.effectivePool ? { effectivePool: mark(coder.effectivePool) } : {}),
      ...(coder.effectivePoolByProject
        ? {
            effectivePoolByProject: Object.fromEntries(
              Object.entries(coder.effectivePoolByProject).map(([id, pool]) => [id, mark(pool)]),
            ),
          }
        : {}),
    };
  });
}
