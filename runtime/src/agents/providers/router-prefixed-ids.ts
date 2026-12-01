/**
 * A CLIProxyAPI router lists each account's models a second time under the prefix its operator set on that account
 * (`<prefix>/<model>`, CLIProxyAPI v8.0.52 `sdk/cliproxy/service_models.go` applyModelPrefixes). With
 * `force-model-prefix: false` the plain ids stay too, so the pooled model list carries a copy of every model per
 * prefixed account. Those copies are how one account is pinned, which Arc does through derived accounts (router full
 * integration, S3 and S5), never by listing them: in the pooled list they would only add rows the catalogue can't
 * name (router full integration S4). Leaf-only: a pure filter.
 */

/** A prefix as CLIProxyAPI accepts one: a plain word, no slash (`a1`, `team-a`). */
const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;

/** The id after its prefix, when `id` is a prefixed copy of an id the same list carries plain; else undefined. */
export function routerPrefixedCopyBase(id: string, listed: ReadonlySet<string>): string | undefined {
  const trimmed = id.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const prefix = trimmed.slice(0, slash);
  const base = trimmed.slice(slash + 1);
  return PREFIX_RE.test(prefix) && base && !base.includes("/") && listed.has(base) ? base : undefined;
}

/**
 * A router's model list without the per-account prefixed copies: an id `<prefix>/<base>` goes only when `<base>`
 * itself is listed, so a model reached only under a slash (an `org/model` id) stays.
 */
export function dropRouterPrefixedCopies<T extends { id: string }>(rows: readonly T[]): T[] {
  const listed = new Set(rows.map((row) => row.id.trim()));
  return rows.filter((row) => routerPrefixedCopyBase(row.id, listed) === undefined);
}
