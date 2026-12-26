/**
 * The order of the provider panel's tiles (Frank, 2026-11-15: "always see the active accounts first, with everything
 * else in its usual order after ... one list", then "things with progress meters first", meaning "providers that
 * supply usage"). The usual order is the operator's own (`sortHeaderChipsByProviderOrder`: the Accounts page's
 * provider order, then each provider's failover order). This sorts it, stably, into four parts that show as one list,
 * with no heading or divider between them:
 *
 *   0. active accounts whose provider supplies usage;
 *   1. active accounts whose provider does not;
 *   2. inactive accounts whose provider supplies usage;
 *   3. inactive accounts whose provider does not.
 *
 * The accounts of the pool in force come before all others (Frank, 2026-12-24), each group in these four parts, and the
 * pool's own in the pool's order (./usePoolTileOrder.ts).
 *
 * Each part keeps the usual order. Background services is not an account and stays the strip's last tile. Pure, so
 * each rule is tested directly; the panel holds the parts still while it is open (./useHeldTileOrder.ts).
 */
import { headerChipSuppliesUsage, type HeaderChip } from "./header-chips";
import type { HeaderTileState } from "./tile-state";

/**
 * Is an account in use and available, read from what its tile says? Every state is named, so a new one has to be
 * placed here before the panel compiles. Inactive: paused on a cooldown ("back in 2d 20h"), not read yet, idle,
 * signed out, or any other problem. An account the operator switched off has no tile at all.
 */
const ACTIVE_BY_TILE_STATE: Record<HeaderTileState["kind"], boolean> = {
  meter: true,
  blocked: false,
  tokens: true,
  balance: true,
  "no-limits": true,
  // A paired-computer sign-in whose CLI has not reported quota yet (e.g. agy < 1.5.30) is still usable unless paused.
  "not-reported": true,
  paused: false,
  waiting: false,
  idle: false,
  "signed-out": false,
  problem: false,
  "not-used-in-arc": false,
};

export function tileStateIsActive(state: HeaderTileState): boolean {
  return ACTIVE_BY_TILE_STATE[state.kind];
}

/** Which of the four parts a tile sorts into, 0 first. */
export type TileOrderPart = 0 | 1 | 2 | 3;

export function tileOrderPart(chip: HeaderChip, state: HeaderTileState): TileOrderPart {
  const active = tileStateIsActive(state);
  const usage = headerChipSuppliesUsage(chip);
  if (active) return usage ? 0 : 1;
  return usage ? 2 : 3;
}

/** Each tile's part, by chip key, from the tiles' current states. A tile with no state yet reads as idle. */
export function tileOrderParts(
  chips: readonly HeaderChip[],
  states: Record<string, HeaderTileState>,
): Record<string, TileOrderPart> {
  return Object.fromEntries(
    chips.map((chip) => [chip.key, tileOrderPart(chip, states[chip.key] ?? { kind: "idle" })]),
  );
}

/**
 * The chips in their four parts, each part in the order `chips` came in (the usual order). A chip missing from
 * `parts` sorts with the inactive ones whose provider does not supply usage, last. The accounts of `poolOrder` come
 * first, in the same four parts, each part in that order.
 */
export function orderChipsActiveFirst(
  chips: readonly HeaderChip[],
  parts: Record<string, TileOrderPart>,
  poolOrder: readonly string[] = [],
): HeaderChip[] {
  const partOf = (chip: HeaderChip): number => parts[chip.key] ?? 3;
  const rankOf = (chip: HeaderChip): number => {
    // A paired computer's sign-in has its account id on its usage alone (`HeaderChip.profileId` is absent there).
    const profileId = chip.profileId ?? (chip.provider?.signIn ? chip.provider.profileId : undefined);
    const index = profileId ? poolOrder.indexOf(profileId) : -1;
    return index === -1 ? poolOrder.length : index;
  };
  const outside = (chip: HeaderChip): number => (rankOf(chip) < poolOrder.length ? 0 : 1);
  return chips
    .map((chip, index) => ({ chip, index }))
    .sort(
      (a, b) =>
        outside(a.chip) - outside(b.chip) ||
        partOf(a.chip) - partOf(b.chip) ||
        rankOf(a.chip) - rankOf(b.chip) ||
        a.index - b.index,
    )
    .map((entry) => entry.chip);
}
