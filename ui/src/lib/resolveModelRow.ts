/**
 * Find the catalogue row a model reference names, without flipping a coin.
 *
 * A model id is not a key; provider + id is. `models.list` legitimately
 * carries the same id under more than one provider with different context
 * windows (the same model on a per-token API and on a subscription surface,
 * each serving its own window), because two services offering the same model
 * is the catalogue being accurate, not a duplicate (#573). A reference spelled `provider/id` is
 * unambiguous. A bare id may match several rows, and the old code took the
 * first in list order -- right about half the time and never obviously wrong,
 * which is the shape a test suite quietly passes.
 *
 * The rule, in order:
 *  1. `provider/id` matches exactly that row.
 *  2. A bare id matching exactly one row keeps it -- today's behaviour.
 *  3. A bare id matching several rows takes the one whose provider is the
 *     session's serving provider, when the caller knows it.
 *  4. Otherwise: no row. The caller shows the id unenriched rather than
 *     enriching it from a row that may be the wrong service.
 */
export type ResolvableModelRow = {
  id: string;
  provider: string;
  name?: string;
  foldedIds?: readonly string[];
  effortVariants?: Readonly<Record<string, string>>;
};

/**
 * True when `ref` (`provider/id` or bare `id`) refers to `row` directly or to
 * any effort-variant sibling folded into `row`.
 */
export function modelRowMatchesRef(
  row: Pick<ResolvableModelRow, "provider" | "id" | "foldedIds"> | null | undefined,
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
  row: Pick<ResolvableModelRow, "provider" | "id" | "effortVariants"> | null | undefined,
  level: string | null | undefined,
  fallbackRef?: string | null,
): string | null {
  if (!row) return fallbackRef ?? null;
  const variantId = level ? row.effortVariants?.[level] : undefined;
  return `${row.provider}/${variantId ?? row.id}`;
}

export function resolveModelRow<T extends ResolvableModelRow>(
  rows: readonly T[],
  ref: string | null | undefined,
  options?: {
    /** The provider that is actually serving this session, if known. */
    servingProvider?: string | null;
    /** Also accept a row whose display name equals the bare ref. */
    matchName?: boolean;
  },
): T | null {
  const wanted = ref?.trim();
  if (!wanted) return null;

  const slash = wanted.indexOf("/");
  if (slash > 0) {
    const provider = wanted.slice(0, slash);
    const id = wanted.slice(slash + 1);
    return (
      rows.find((r) => r.provider === provider && r.id === id) ??
      rows.find((r) => r.provider === provider && Boolean(r.foldedIds?.includes(id))) ??
      null
    );
  }

  const matches = rows.filter(
    (r) =>
      r.id === wanted ||
      Boolean(r.foldedIds?.includes(wanted)) ||
      (options?.matchName === true && r.name === wanted),
  );
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) return null;

  const serving = options?.servingProvider?.trim();
  if (serving) {
    const byServing = matches.find((r) => r.provider === serving);
    if (byServing) return byServing;
  }
  return null;
}
