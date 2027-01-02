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
export function resolveOcToolAlias(
  name: string,
  exists: (candidate: string) => boolean,
  allowRouterPrefix = true,
): string | undefined {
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
  const stripped = allowRouterPrefix ? stripRouterMcpToolPrefix(trimmed) : undefined;
  return stripped ? resolveOcToolAlias(stripped, exists, false) : undefined;
}

// CLIProxyAPI's Claude-subscription tool-name prefix (`mcp__<w>_<w>__<w>_<name>`); a registered name always wins.
const ROUTER_MCP_TOOL_PREFIX = /^mcp__[a-z0-9]+_[a-z0-9]+__[a-z0-9]+_(.+)$/i;
// Bare single-word router prefix (`<w>_<name>`) for multi-word names only, excluding `oc_`.
const BARE_ROUTER_TOOL_PREFIX = /^(?!oc_)[a-z0-9]+_([a-z0-9]+_.+)$/i;

export function stripRouterMcpToolPrefix(name: string): string | undefined {
  return ROUTER_MCP_TOOL_PREFIX.exec(name.trim())?.[1];
}

export function stripBareRouterPrefix(name: string): string | undefined {
  return BARE_ROUTER_TOOL_PREFIX.exec(name.trim())?.[1];
}

type ToolNameArgSpec = { fields: readonly string[]; when?: (args: Record<string, unknown>) => boolean };

const TOOL_NAME_ARG_SPECS: Readonly<Record<string, ToolNameArgSpec>> = {
  tools_load: { fields: ["tools", "names"] },
  tools_search: { fields: ["name"] },
  tools_manage: { fields: ["tool"] },
  pins: { fields: ["value"], when: (args) => args.kind === "tool" },
  teammate: { fields: ["tools"], when: (args) => args.action === "start" },
};

export function normalizeRouterToolNamesInArgs(
  toolName: string,
  args: unknown,
  exists: (candidate: string) => boolean,
): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return args;
  }
  const record = args as Record<string, unknown>;
  const spec = Object.hasOwn(TOOL_NAME_ARG_SPECS, toolName) ? TOOL_NAME_ARG_SPECS[toolName] : undefined;
  if (!spec || (spec.when && !spec.when(record))) {
    return args;
  }
  const rewrite = (value: unknown) =>
    typeof value === "string" && stripRouterMcpToolPrefix(value) ? (resolveOcToolAlias(value, exists) ?? value) : value;
  let next: Record<string, unknown> | undefined;
  for (const field of spec.fields) {
    if (!Object.hasOwn(record, field)) {
      continue;
    }
    const current = record[field];
    let updated: unknown = current;
    if (Array.isArray(current)) {
      const mapped = current.map(rewrite);
      if (mapped.some((item, index) => item !== current[index])) {
        updated = mapped;
      }
    } else {
      updated = rewrite(current);
    }
    if (updated !== current) {
      next ??= { ...record };
      next[field] = updated;
    }
  }
  return next ?? args;
}
