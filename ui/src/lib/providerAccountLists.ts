import { PROVIDER_OFFER_KIND_LABELS, ROUTABLE_KINDS, type ProviderOfferKind } from "@/lib/provider-kinds";
import type { RoutablePlace } from "@/lib/routableListMove";

/**
 * What the Providers page does with the two account lists: which list an
 * account is in, what its row says it serves and is kept from, and what a move
 * writes. Pure, so a drag, an arrow and the keyboard all write the same thing.
 *
 * Providers have ONE order. The page keeps two levels of it, as the runtime
 * reads them: the providers' order (the routing store's `providerOrder`) and
 * each provider's accounts' order (the credential store's). A move inside a
 * list writes one of the two; a move between the lists writes the account's
 * place, and the order when the account was dropped at a place in the routable
 * list rather than at its end.
 */

export interface AccountListRow {
  /** The account's id, `<provider>:<label>`. */
  id: string;
  provider: string;
  /** Only a stored account has a place to move. */
  source?: string;
  /** What the runtime answered for chat. Absent: routable. */
  routable?: boolean;
  catalogueKinds?: readonly ProviderOfferKind[];
}

/** The runtime answers `routable: false` for an account placed in the lower list; every other row is routable. */
export function isAccountRoutable(row: Pick<AccountListRow, "routable">): boolean {
  return row.routable !== false;
}

function sentence(kinds: readonly ProviderOfferKind[]): string {
  const names = kinds.map((kind) => PROVIDER_OFFER_KIND_LABELS[kind].toLowerCase());
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * What the row says about itself: the kinds it is picked for by itself, and the
 * kinds it is kept from. A provider the catalogue lists no kinds for serves
 * chat, as a custom endpoint does. A routable account is kept from nothing; a
 * not-routable one is kept from the kinds that read the place (chat), and still
 * serves the others by itself.
 */
export function accountServes(row: Pick<AccountListRow, "routable" | "catalogueKinds">): {
  serves?: string;
  keptFrom?: string;
} {
  const offered: readonly ProviderOfferKind[] = row.catalogueKinds?.length ? row.catalogueKinds : ["chat"];
  if (isAccountRoutable(row)) return { serves: sentence(offered) };
  const placed = offered.filter((kind) => (ROUTABLE_KINDS as readonly string[]).includes(kind));
  const rest = offered.filter((kind) => !placed.includes(kind));
  return {
    ...(rest.length > 0 ? { serves: sentence(rest) } : {}),
    ...(placed.length > 0 ? { keptFrom: sentence(placed) } : {}),
  };
}

export type OrderWrite =
  | { kind: "accounts"; provider: string; order: string[] }
  | { kind: "providers"; order: string[] };

/**
 * Dragging a row onto another row of the same provider reorders that provider's
 * accounts (the first try among them); onto a row of another provider it moves
 * the whole provider to that place (the providers' order). `flat` is every
 * account in the order they are in now, both lists; `list` is the list the row
 * is moved in, and `from`/`to` are places in it as they stand before the move.
 */
export function planReorder(
  flat: readonly AccountListRow[],
  list: readonly AccountListRow[],
  from: number,
  to: number,
): OrderWrite | null {
  const src = list[from];
  const target = list[to];
  if (!src || !target || src.id === target.id) return null;

  if (src.provider === target.provider) {
    const ids = flat.filter((row) => row.provider === src.provider).map((row) => row.id);
    const fromIndex = ids.indexOf(src.id);
    const toIndex = ids.indexOf(target.id);
    if (fromIndex === -1 || toIndex === -1) return null;
    const order = ids.filter((id) => id !== src.id);
    order.splice(order.indexOf(target.id) + (fromIndex < toIndex ? 1 : 0), 0, src.id);
    return { kind: "accounts", provider: src.provider, order };
  }

  const providers = [...new Set(flat.map((row) => row.provider))];
  const fromIndex = providers.indexOf(src.provider);
  const toIndex = providers.indexOf(target.provider);
  const order = providers.filter((id) => id !== src.provider);
  order.splice(order.indexOf(target.provider) + (fromIndex < toIndex ? 1 : 0), 0, src.provider);
  return { kind: "providers", order };
}

export interface MovePlan {
  /** The account's place, when the move crossed from one list to the other. */
  place?: { profileId: string; place: "routable" | "not_routable" };
  order?: OrderWrite;
}

/**
 * Where an account that joins the routable list without a drop place lands: after
 * the routable accounts of its own provider (a key goes behind the sign-in of the
 * same provider, never ahead of it), and when the provider has none there, after
 * the provider of the list's last row. The order it already has is not rewritten.
 */
function planJoinLast(
  flat: readonly AccountListRow[],
  routable: readonly AccountListRow[],
  moved: AccountListRow,
): OrderWrite | null {
  const own = routable.filter((row) => row.provider === moved.provider);
  if (own.length > 0) {
    const ids = flat.filter((row) => row.provider === moved.provider).map((row) => row.id);
    const rest = ids.filter((id) => id !== moved.id);
    const after = Math.max(...own.map((row) => rest.indexOf(row.id)));
    const order = [...rest.slice(0, after + 1), moved.id, ...rest.slice(after + 1)];
    return order.every((id, index) => id === ids[index]) ? null : { kind: "accounts", provider: moved.provider, order };
  }
  const last = routable[routable.length - 1];
  if (!last) return null;
  const providers = [...new Set(flat.map((row) => row.provider))];
  const rest = providers.filter((id) => id !== moved.provider);
  const order = [...rest.slice(0, rest.indexOf(last.provider) + 1), moved.provider, ...rest.slice(rest.indexOf(last.provider) + 1)];
  return order.every((id, index) => id === providers[index]) ? null : { kind: "providers", order };
}

/**
 * What a move of one row writes. `routable` and `notRoutable` are the lists as
 * they stood before the move, and `to` is where the row landed. A row that
 * crosses to the lower list changes its place only. One that crosses to the
 * routable list changes its place and its order: where it was dropped, or, at
 * the end of the list, behind what is routable of its own provider and then
 * behind the list's last provider, so a key made routable never becomes the
 * first automatic try by the order it happened to have. In the lower list, whose
 * order decides nothing, a row moves among its own provider's accounts only: a
 * drag onto another provider's account would move that whole provider, routable
 * accounts and all.
 */
export function planMove(
  flat: readonly AccountListRow[],
  lists: { routable: readonly AccountListRow[]; notRoutable: readonly AccountListRow[] },
  from: RoutablePlace,
  to: RoutablePlace,
): MovePlan {
  const source = lists[from.list];
  const moved = source[from.index];
  if (!moved) return {};
  if (from.list === to.list) {
    if (from.list === "notRoutable" && source[to.index]?.provider !== moved.provider) return {};
    const order = planReorder(flat, source, from.index, to.index);
    return order ? { order } : {};
  }
  const plan: MovePlan = {
    place: { profileId: moved.id, place: to.list === "routable" ? "routable" : "not_routable" },
  };
  if (to.list === "routable") {
    const order =
      to.index < lists.routable.length
        ? planReorder(flat, [...lists.routable, moved], lists.routable.length, to.index)
        : planJoinLast(flat, lists.routable, moved);
    if (order) plan.order = order;
  }
  return plan;
}
