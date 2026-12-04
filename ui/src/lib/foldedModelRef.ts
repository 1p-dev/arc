/**
 * Helpers for matching saved model refs against effort-folded display rows and
 * resolving the Option A sibling id to dispatch for a chosen effort level.
 */

export type FoldedRefRow = {
  id: string;
  provider: string;
  foldedIds?: readonly string[];
  effortVariants?: Readonly<Record<string, string>>;
};

/**
 * True when `ref` (`provider/id` or bare `id`) refers to `row` directly or to
 * any effort-variant sibling folded into `row`.
 */
export function modelRowMatchesRef(
  row: Pick<FoldedRefRow, "provider" | "id" | "foldedIds"> | null | undefined,
  ref: string | null | undefined,
): boolean {
  const wanted = ref?.trim();
  if (!row || !wanted) return false;
  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const provider = wanted.slice(0, slash);
    const id = wanted.slice(slash + 1);
    if (row.provider !== provider) return false;
    return row.id === id || Boolean(row.foldedIds?.includes(id));
  }
  return row.id === wanted || Boolean(row.foldedIds?.includes(wanted));
}

/**
 * Option A dispatch ref for a folded model row at `level`: returns
 * `provider/<variantId>` when `row.effortVariants[level]` names the sibling id
 * for that level, else `provider/<row.id>` (or `fallbackRef`).
 */
export function resolveEffortVariantRef(
  row: Pick<FoldedRefRow, "provider" | "id" | "effortVariants"> | null | undefined,
  level: string | null | undefined,
  fallbackRef?: string | null,
): string | null {
  if (!row) return fallbackRef ?? null;
  const variantId = level ? row.effortVariants?.[level] : undefined;
  return `${row.provider}/${variantId ?? row.id}`;
}
