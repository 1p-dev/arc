/**
 * What a move in the Providers page's list of accounts writes. Pure, so a drag,
 * the keyboard and the row's menu all write the same thing.
 *
 * Providers have ONE order. The page keeps two levels of it, as the runtime
 * reads them: the providers' order (the routing store's `providerOrder`) and
 * each provider's accounts' order (the credential store's). A move writes one
 * of the two. Where an account is used, kind by kind, is its Used for panel's
 * switches (routing experience, section 05), never a move in this list.
 */

export interface AccountListRow {
  /** The account's id, `<provider>:<label>`. */
  id: string;
  provider: string;
}

export type OrderWrite =
  | { kind: "accounts"; provider: string; order: string[] }
  | { kind: "providers"; order: string[] };

/**
 * Dragging a row onto another row of the same provider reorders that provider's
 * accounts (the first try among them); onto a row of another provider it moves
 * the whole provider to that place (the providers' order). `flat` is every
 * account in the order they are in now; `list` is the list the row is moved
 * in, and `from`/`to` are places in it as they stand before the move.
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
