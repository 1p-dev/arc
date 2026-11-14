import type { ListedKind } from "../agents/routing/kind-resolver.js";
import { readKindLists, readKindSeed, writeKindLists, writeKindSeed } from "../agents/routing/store.js";
import { curatedDispatchModelId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { RetiredSetting } from "./provider-readd-check.js";

/**
 * The old one-pick settings, read into the kinds' two lists (routable model
 * lists plan, phase 4). An instance that chose a decision model
 * (`agents.defaults.judgementModel`) or a search provider
 * (`tools.web.search.provider`) keeps that pick as the first row of the kind's
 * routable list, ahead of anything already placed; the rows nobody placed stay
 * in their default order behind it. The seed runs at every boot and carries a
 * value once: the routing store remembers which value it carried, so a pick the
 * operator has since moved is not put back first, and a value an older writer
 * (the setup wizard) stored later is carried at the next boot.
 *
 * The setting stays in the config until the sweep (phase 8) retires its key; no
 * reader looks at it any more. What the seed carried is reported to the re-add
 * check as a retired setting, by name only, so the operator hears of it.
 */

const log = createSubsystemLogger("gateway/kind-lists-seed");

type PickSource = {
  kind: ListedKind;
  /** The config path of the old setting, as the re-add notice names it. */
  setting: string;
  /** The pick as the old setting held it, or undefined when none. */
  read: (cfg: PlayerOneConfig) => string | undefined;
  /** The row key the pick is, as the kind's lists spell it. */
  toKey: (pick: string) => string | undefined;
};

const PICKS: readonly PickSource[] = [
  {
    kind: "judgement",
    setting: "agents.defaults.judgementModel",
    read: (cfg) => cfg.agents?.defaults?.judgementModel,
    toKey: (pick) => {
      const slash = pick.indexOf("/");
      // A superseded id runs as its successor, as the judge always read it.
      return slash > 0 && slash < pick.length - 1
        ? `${pick.slice(0, slash)}/${curatedDispatchModelId(pick.slice(0, slash), pick.slice(slash + 1))}`
        : undefined;
    },
  },
  {
    kind: "web-search",
    setting: "tools.web.search.provider",
    read: (cfg) => cfg.tools?.web?.search?.provider,
    toKey: (pick) => pick.toLowerCase(),
  },
];

/**
 * Carry each old pick into its kind's lists once. Returns the settings it
 * carried this boot (none on a later boot). Never throws: a diagnostic must not
 * cost a boot, and a pick not carried is carried at the next one.
 */
export async function seedKindListsFromConfig(cfg: PlayerOneConfig): Promise<RetiredSetting[]> {
  const carried: RetiredSetting[] = [];
  for (const source of PICKS) {
    try {
      const pick = source.read(cfg)?.trim();
      const key = pick ? source.toKey(pick) : undefined;
      if (!pick || !key || readKindSeed(source.kind) === pick) {
        continue;
      }
      const placed = readKindLists(source.kind);
      await writeKindLists(source.kind, {
        routable: [key, ...placed.routable.filter((other) => other !== key)],
        notRoutable: placed.notRoutable.filter((other) => other !== key),
      });
      writeKindSeed(source.kind, pick);
      carried.push({ purpose: source.kind, setting: source.setting });
      log.info(`evt=kind_pick_carried kind=${source.kind}`);
    } catch (err) {
      log.warn(`evt=kind_pick_carry_failed kind=${source.kind} error=${formatErrorMessage(err)}`);
    }
  }
  return carried;
}
