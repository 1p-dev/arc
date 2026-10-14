/**
 * The registered name a tool name means, given the names that exist.
 *
 * Most built-in tools are registered under the `oc_` prefix (`oc_sessions_history`,
 * `oc_browser`, `oc_cron`, ...; see the rename in `agents/player-one-tools.ts`), while
 * guidance, older transcripts and agents themselves often write the same name
 * without it. A name that exists is itself; otherwise an unprefixed name whose
 * `oc_` form exists means that tool (#869). Undefined when neither exists.
 *
 * Import-free on purpose: the catalogue (`tools_search`, `tools_load`) and the
 * live attach that runs a `tools_load` call both resolve names through it, and
 * the live attach must not drag the catalogue in.
 */
export function resolveOcToolAlias(name: string, exists: (candidate: string) => boolean): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) {
    return undefined;
  }
  if (exists(trimmed)) {
    return trimmed;
  }
  if (!trimmed.startsWith("oc_") && exists(`oc_${trimmed}`)) {
    return `oc_${trimmed}`;
  }
  return undefined;
}
