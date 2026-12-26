/**
 * Stale tool names in agent policies.
 *
 * A tool rename leaves the old name behind in whatever policy lists happened
 * to hold it. It matches no tool, so it grants nothing; what it does is make
 * every agent construction warn that the allowlist contains unknown entries
 * (`tool-policy-pipeline.ts`), once per agent, for ever. Until #658 the only
 * removal was the Agents > Tools panel, one agent at a time.
 *
 * This module is the pure half: find the name, take it out, say what kind of
 * name it is. It reads and returns plain data, so the RPC that owns the two
 * stores (`tools/rpc.ts`) and the tests can share one definition of "the name
 * is in this list" and "the name is out of this list and nothing else moved".
 *
 * The two stores are deliberately separate here. `plugin-state.json` holds the
 * operator override (`toolConfig[agentId]`, group + alsoAllow + deny) and
 * `1p.json` holds the RESOLVED config the provisioning sweep writes.
 * `resolveAgentTools` rebuilds the resolved config from the group template plus
 * the override, so removing a name from the resolved config alone is undone by
 * the next sweep: a caller has to clear both, which is why the find and remove
 * functions come in a pair for each store.
 */

/** The lists on a resolved tool config that can name a tool. */
export const RESOLVED_POLICY_LISTS = ["allow", "alsoAllow", "deny", "sandbox.allow", "sandbox.deny"] as const;
export type ResolvedPolicyList = (typeof RESOLVED_POLICY_LISTS)[number];

/** The lists on a stored operator override that can name a tool. */
export const STORED_POLICY_LISTS = ["alsoAllow", "deny"] as const;
export type StoredPolicyList = (typeof STORED_POLICY_LISTS)[number];

/**
 * Old tool names that survive in policy lists after a rename, and the name the
 * tool answers to now. One owner for the fact "this policy entry is the former
 * spelling of a tool that still exists": the preview reports it so an operator
 * removing `host_site` can see that `hosting` is the live name.
 *
 * A name belongs here only when the rename is finished: the old name registers
 * nothing, no shipped group template still emits it (which
 * `agent-tool-groups-retired-names.test.ts` enforces), and the new name
 * registers the same capability. That is what makes it safe for the preview to
 * tell an operator the entry can go.
 *
 * `browser` and `oc_gateway` are deliberately NOT here. They are also spellings
 * no tool registers, but the group templates still name them on purpose and
 * `agent-tool-reachability-inventory.test.ts` documents each one; calling them
 * retired would advise a removal the next sweep undoes.
 *
 * A retired name keeps its meaning wherever a policy is read: `TOOL_NAME_ALIASES`
 * (`tool-policy-shared.ts`) folds every entry here, so the construction filter,
 * the group merge and the allowlist reader all read a deny of `judge` as a
 * deny of `decide`, and the stored-policy migration writes the live name in
 * its place (`agent-tool-config.ts`). A rename must never widen a deny.
 * This module imports nothing, so that table can read it from anywhere.
 */
export const RENAMED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  host_site: "hosting",
  judge: "decide",
};

/**
 * The name a retired spelling's tool answers to now, or undefined for any other
 * name. The `oc_` form of a retired name (`oc_host_site`) is a spelling of the
 * same tool, as the construction filter reads it. An own-key lookup: a policy
 * entry is free text, and `constructor` must not read as a rename to `Object`.
 */
export function renamedToolName(name: string): string | undefined {
  const key = normaliseStaleToolName(name);
  const unprefixed = key.startsWith("oc_") ? key.slice(3) : key;
  return Object.hasOwn(RENAMED_TOOL_ALIASES, unprefixed) ? RENAMED_TOOL_ALIASES[unprefixed] : undefined;
}

/** What a policy entry is, against the tools this runtime actually has. */
export type ToolNameClassification =
  /** A tool of this name is registered: removing it takes a capability away. */
  | "registered"
  /** The former spelling of a tool that still exists under its new name. */
  | "alias"
  /** No tool of this name, and no rename we know of. Dead weight. */
  | "unknown";

/** A resolved tool config, as `agents.list[].tools` holds it. */
export type ResolvedToolPolicy = {
  profile?: string;
  allow?: string[];
  alsoAllow?: string[];
  deny?: string[];
  sandbox?: { tools?: { allow?: string[]; deny?: string[] } };
};

/** A stored operator override, as `toolConfig[agentId]` holds it. */
export type StoredToolPolicy = {
  alsoAllow?: string[];
  deny?: string[];
  operatorDeny?: string[];
};

/**
 * The comparison every function here uses. Tool names are lower-case by
 * contract, and a policy list is hand-editable, so a stray `Host_Site` or a
 * trailing space is the operator's typo rather than a different tool. Nothing
 * else is normalised: `normalizeToolName` would strip the `oc_` prefix and fold
 * the dispatch aliases, which would let a purge of `gateway` silently take
 * `oc_gateway` with it.
 */
export function normaliseStaleToolName(name: string): string {
  return name.trim().toLowerCase();
}

function listMatches(list: string[] | undefined, name: string): boolean {
  return (
    Array.isArray(list) && list.some((entry) => typeof entry === "string" && normaliseStaleToolName(entry) === name)
  );
}

/**
 * The list without `name`. A retired spelling is written as the tool's current
 * name instead, in its place, unless the list names that already: the entry
 * means the tool (`TOOL_NAME_ALIASES`), so taking it out of a deny would hand
 * the tool back, and out of an allow would take it away (2026-11-17).
 */
function withoutName(list: string[], name: string): string[] {
  const matches = (entry: unknown) => typeof entry === "string" && normaliseStaleToolName(entry) === name;
  const liveName = renamedToolName(name);
  if (!liveName || listMatches(list, liveName)) {
    return list.filter((entry) => !matches(entry));
  }
  let placed = false;
  return list.flatMap((entry) => {
    if (!matches(entry)) {
      return [entry];
    }
    if (placed) {
      return [];
    }
    placed = true;
    return [liveName];
  });
}

function sameEntries(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

/** Which lists of a resolved config name this tool. Order follows RESOLVED_POLICY_LISTS. */
export function findToolNameInResolvedPolicy(
  tools: ResolvedToolPolicy | undefined,
  name: string,
): ResolvedPolicyList[] {
  if (!tools) {
    return [];
  }
  const wanted = normaliseStaleToolName(name);
  if (!wanted) {
    return [];
  }
  const found: ResolvedPolicyList[] = [];
  if (listMatches(tools.allow, wanted)) {
    found.push("allow");
  }
  if (listMatches(tools.alsoAllow, wanted)) {
    found.push("alsoAllow");
  }
  if (listMatches(tools.deny, wanted)) {
    found.push("deny");
  }
  if (listMatches(tools.sandbox?.tools?.allow, wanted)) {
    found.push("sandbox.allow");
  }
  if (listMatches(tools.sandbox?.tools?.deny, wanted)) {
    found.push("sandbox.deny");
  }
  return found;
}

/** Which lists of a stored override name this tool. */
export function findToolNameInStoredPolicy(
  stored: StoredToolPolicy | undefined | null,
  name: string,
): StoredPolicyList[] {
  if (!stored) {
    return [];
  }
  const wanted = normaliseStaleToolName(name);
  if (!wanted) {
    return [];
  }
  const found: StoredPolicyList[] = [];
  if (listMatches(stored.alsoAllow, wanted)) {
    found.push("alsoAllow");
  }
  if (listMatches(stored.deny, wanted)) {
    found.push("deny");
  }
  return found;
}

/**
 * Take the name out of every list of a resolved config; a retired spelling
 * becomes the tool's current name instead (`withoutName`), so the policy means
 * what it meant.
 *
 * Every entry that is not the name survives, in place, byte for byte: the
 * lists are filtered, never rebuilt or re-sorted, and `profile` and any key
 * this module does not know about are carried through untouched.
 *
 * A list the removal empties is dropped rather than left as `[]`, which is the
 * shape `resolveTools` emits (it writes a list only when it has entries). That
 * matters: `sameResolvedConfig` is what the boot sweep and `agent.tools.set`
 * skip a write on, and an empty list left behind would read as a difference on
 * some paths and not others. `sandbox.tools` itself stays, empty or not,
 * because `resolveTools` writes it for every group that defines one.
 *
 * Returns the input object itself when the name is absent, so a caller can use
 * identity to decide whether it has anything to write.
 */
export function removeToolNameFromResolvedPolicy(
  tools: ResolvedToolPolicy,
  name: string,
): { tools: ResolvedToolPolicy; removedFrom: ResolvedPolicyList[] } {
  const removedFrom = findToolNameInResolvedPolicy(tools, name);
  if (removedFrom.length === 0) {
    return { tools, removedFrom };
  }
  const wanted = normaliseStaleToolName(name);
  const next: ResolvedToolPolicy = { ...tools };
  for (const key of ["allow", "alsoAllow", "deny"] as const) {
    const list = next[key];
    if (!Array.isArray(list)) {
      continue;
    }
    const pruned = withoutName(list, wanted);
    if (sameEntries(pruned, list)) {
      continue;
    }
    if (pruned.length === 0) {
      delete next[key];
    } else {
      next[key] = pruned;
    }
  }
  const sandboxTools = tools.sandbox?.tools;
  if (sandboxTools) {
    const nextSandboxTools: { allow?: string[]; deny?: string[] } = { ...sandboxTools };
    for (const key of ["allow", "deny"] as const) {
      const list = nextSandboxTools[key];
      if (!Array.isArray(list)) {
        continue;
      }
      const pruned = withoutName(list, wanted);
      if (sameEntries(pruned, list)) {
        continue;
      }
      if (pruned.length === 0) {
        delete nextSandboxTools[key];
      } else {
        nextSandboxTools[key] = pruned;
      }
    }
    next.sandbox = { ...tools.sandbox, tools: nextSandboxTools };
  }
  return { tools: next, removedFrom };
}

/**
 * Take the name out of a stored operator override. Same rules as above, except
 * that an emptied list stays as `[]`: `setAgentToolConfig` stores both lists
 * unconditionally (`alsoAllow: dedupeSort(next.alsoAllow ?? [])`), so an
 * absent key and an empty one are the same stored entry.
 */
export function removeToolNameFromStoredPolicy(
  stored: StoredToolPolicy,
  name: string,
): { stored: { alsoAllow: string[]; deny: string[]; operatorDeny?: string[] }; removedFrom: StoredPolicyList[] } {
  const removedFrom = findToolNameInStoredPolicy(stored, name);
  const wanted = normaliseStaleToolName(name);
  return {
    stored: {
      alsoAllow: withoutName(stored.alsoAllow ?? [], wanted),
      deny: withoutName(stored.deny ?? [], wanted),
      ...(stored.operatorDeny !== undefined ? { operatorDeny: withoutName(stored.operatorDeny, wanted) } : {}),
    },
    removedFrom,
  };
}

/**
 * What kind of name this is, against the tools the runtime has right now.
 *
 * `registeredToolNames` is the caller's view of the live tool set -- the
 * catalogue plus the shipped core ids, which is the same pair the unknown-entry
 * warning classifies against (`stripPluginOnlyAllowlist`), so the preview and
 * the warning cannot disagree about whether a name is dead.
 */
export function classifyStaleToolName(
  name: string,
  registeredToolNames: ReadonlySet<string>,
): { classification: ToolNameClassification; aliasOf?: string } {
  const wanted = normaliseStaleToolName(name);
  if (registeredToolNames.has(wanted)) {
    return { classification: "registered" };
  }
  const aliasOf = renamedToolName(wanted);
  if (aliasOf) {
    return { classification: "alias", aliasOf };
  }
  return { classification: "unknown" };
}
