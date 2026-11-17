import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isToolAllowedByPolicyName } from "../../runtime/src/agents/tool-policy-match.js";
import { currentToolName, normalizeToolName, TOOL_NAME_ALIASES } from "../../runtime/src/agents/tool-policy-shared.js";
import { resolveTools, type ResolvedToolConfig } from "../../runtime/src/agents/tools/policy/agent-groups.js";
import { allowlistFromConfig } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { RENAMED_TOOL_ALIASES } from "../../runtime/src/agents/tools/policy/stale-tool-name.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  TOOL_CONFIG_VERSION,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";

/**
 * A tool rename must never widen a deny. A policy entry under a tool's former
 * name means the tool under its current name, wherever the policy is read: the
 * stored override across a version migration, the merge with the group
 * template, the allowlist reader, and the construction filter.
 *
 * Until 2026-11-17 the migration DROPPED a retired name from a stored `deny`.
 * A stored `deny: ["judge"]` denied `decide` (through `normalizeToolName`)
 * until the next `TOOL_CONFIG_VERSION` bump took the entry out, and `decide`
 * was granted again by the group template. `host_site` was worse: nothing
 * folded it, so a deny of it stopped denying `hosting` on the day of the
 * rename. The teammate merge pass found it by reading
 * (.local/arc-build/teammate-merge-pass.md, section 4, point 4).
 */

/** Every other spelling the runtime folds, and the name the tool has now: both tables. */
const RENAMES = Object.entries(TOOL_NAME_ALIASES);

/** The renames a migration rewrites: a finished rename, whose old name registers nothing. */
const RETIRED = Object.entries(RENAMED_TOOL_ALIASES);

let directory: string;
let previousStateDir: string | undefined;

function writeState(state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(directory, "plugin-state.json"), JSON.stringify(state, null, 2) + "\n", "utf-8");
}

function allowlistOf(agentId: string, tools: ResolvedToolConfig): Set<string> | null {
  return allowlistFromConfig({ agents: { list: [{ id: agentId, tools }] } }, agentId);
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "retired-tool-name-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("a retired tool name in a stored policy carries to the current name", () => {
  it("folds every retired name, so the pairs below cover both tables", () => {
    for (const [former, current] of RETIRED) {
      expect(TOOL_NAME_ALIASES[former]).toBe(current);
    }
  });

  it.each(RETIRED)("a stored deny of %s still denies %s after the version migration", (former, current) => {
    // The worker template grants both live names (TOOLS_ANY_ACTIVE), so a lost
    // deny shows as the tool coming back.
    expect(resolveTools("worker").alsoAllow).toContain(current);
    writeState({
      toolConfigVersion: TOOL_CONFIG_VERSION - 1,
      toolConfig: { pip: { group: "worker", alsoAllow: [], deny: [former] } },
    });

    loadToolConfigCache();
    const stored = getAgentToolConfig("pip");
    const resolved = resolveTools("worker", { alsoAllow: stored?.alsoAllow, deny: stored?.deny });

    expect(stored?.deny).toContain(current);
    expect(resolved.alsoAllow).not.toContain(current);
    expect(resolved.deny).toContain(current);
    expect(allowlistOf("pip", resolved)?.has(current)).toBe(false);
    expect(isToolAllowedByPolicyName(current, { deny: resolved.deny })).toBe(false);
  });

  it.each(RETIRED)("a stored alsoAllow of %s grants %s after the version migration", (former, current) => {
    writeState({
      toolConfigVersion: TOOL_CONFIG_VERSION - 1,
      toolConfig: { pip: { group: "worker", alsoAllow: [former], deny: [] } },
    });

    loadToolConfigCache();

    expect(getAgentToolConfig("pip")?.alsoAllow).toEqual([current]);
  });

  it.each(RENAMES)("an override stored at the current version under %s reads as %s", (former, current) => {
    // No migration runs on a store at the current version, so a name an RPC or
    // a hand edit stored after the bump reaches the merge as it was written.
    writeState({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { pip: { group: "worker", alsoAllow: [], deny: [former] } },
    });

    loadToolConfigCache();
    const stored = getAgentToolConfig("pip");
    const resolved = resolveTools("worker", { alsoAllow: stored?.alsoAllow, deny: stored?.deny });

    expect(resolved.alsoAllow ?? []).not.toContain(current);
    expect(allowlistOf("pip", resolved)?.has(current)).toBe(false);
  });
});

describe("a retired tool name in a resolved policy is read as the current name", () => {
  it.each(RENAMES)("the allowlist reader honours a deny of %s against %s", (former, current) => {
    // A hand-authored policy the sweep keeps as written (`isRetainedAgentToolPolicy`).
    const tools: ResolvedToolConfig = { profile: "minimal", alsoAllow: [current, "read"], deny: [former] };

    const allowlist = allowlistOf("pip", tools);

    expect(allowlist?.has(current)).toBe(false);
    expect(allowlist?.has("read")).toBe(true);
  });

  it.each(RENAMES)("the allowlist reader grants %s as %s", (former, current) => {
    const tools: ResolvedToolConfig = { profile: "minimal", alsoAllow: [former] };

    expect(allowlistOf("pip", tools)?.has(current)).toBe(true);
  });

  it.each(RENAMES)("the construction filter honours a deny of %s against %s", (former, current) => {
    expect(isToolAllowedByPolicyName(current, { deny: [former] })).toBe(false);
    expect(isToolAllowedByPolicyName(current, { allow: [former] })).toBe(true);
  });
});

/**
 * The construction filter drops the `oc_` prefix before it folds a name, so an
 * entry spelled `oc_judge` denied `decide` there while the group merge and the
 * allowlist reader, which keep the prefix to compare with registered `oc_*`
 * names, read it as a name no tool has (2026-11-17, an edge the review of the
 * retired-name fix left open). Every spelling the filter folds is the tool in
 * all three: the former name, the former name under the prefix, and the
 * current name under the prefix.
 */
const SPELLINGS = RENAMES.flatMap(([former, current]): Array<[spelling: string, current: string]> => [
  [former, current],
  [`oc_${former}`, current],
  [`oc_${current}`, current],
]);

describe("an oc_-prefixed spelling of a renamed tool is the tool", () => {
  it.each(SPELLINGS)("the group merge reads a deny of %s as a deny of %s", (spelling, current) => {
    const resolved = resolveTools("coordinator", { deny: [spelling] });

    expect(resolved.deny).toContain(current);
    expect(resolved.alsoAllow ?? []).not.toContain(current);
    expect(allowlistOf("pip", resolved)?.has(current)).toBe(false);
    expect(isToolAllowedByPolicyName(current, { deny: resolved.deny })).toBe(false);
    // The resolved policy carries the tool's name, not a spelling nothing else reads.
    if (spelling !== current) {
      expect(resolved.deny).not.toContain(spelling);
    }
  });

  it.each(SPELLINGS)("the group merge reads an alsoAllow of %s as a grant of %s", (spelling, current) => {
    const resolved = resolveTools("coordinator", { alsoAllow: [spelling] });

    expect(resolved.alsoAllow).toContain(current);
    if (spelling !== current) {
      expect(resolved.alsoAllow).not.toContain(spelling);
    }
  });

  it.each(SPELLINGS)("a deny of %s beats an alsoAllow of %s in the group merge", (spelling, current) => {
    const resolved = resolveTools("coordinator", { alsoAllow: [current], deny: [spelling] });

    expect(resolved.alsoAllow ?? []).not.toContain(current);
    expect(resolved.deny).toContain(current);
  });

  it.each(SPELLINGS)("the allowlist reader honours a deny of %s against %s", (spelling, current) => {
    const tools: ResolvedToolConfig = { profile: "minimal", alsoAllow: [current, "read"], deny: [spelling] };

    const allowlist = allowlistOf("pip", tools);

    expect(allowlist?.has(current)).toBe(false);
    expect(allowlist?.has("read")).toBe(true);
  });

  it.each(SPELLINGS)("the allowlist reader honours a deny of %s against an allow of %s", (spelling, current) => {
    const exclusive = allowlistOf("pip", { allow: [current, "read"], deny: [spelling] });

    expect(exclusive?.has(current)).toBe(false);
    expect(exclusive?.has("read")).toBe(true);
  });

  it.each(SPELLINGS)("the allowlist reader grants %s as %s, in allow and in alsoAllow", (spelling, current) => {
    expect(allowlistOf("pip", { allow: [spelling] })?.has(current)).toBe(true);
    expect(allowlistOf("pip", { profile: "minimal", alsoAllow: [spelling] })?.has(current)).toBe(true);
  });

  it.each(SPELLINGS)("the construction filter reads %s as %s, so the other two must", (spelling, current) => {
    expect(isToolAllowedByPolicyName(current, { deny: [spelling] })).toBe(false);
    expect(isToolAllowedByPolicyName(current, { allow: [spelling] })).toBe(true);
  });

  it.each(SPELLINGS)("reads %s as %s whatever its case or spacing", (spelling, current) => {
    expect(currentToolName(`  ${spelling.toUpperCase()} `)).toBe(current);
  });

  it("leaves an oc_ name that is no rename as written, for the tools registered under the prefix", () => {
    // Most built-in tools are registered as `oc_*`: stripping the prefix from
    // every entry would stop a deny of `oc_subagents` matching its tool.
    for (const name of ["oc_subagents", "oc_gateway", "oc_resource_status", "oc_constructor"]) {
      expect(currentToolName(name)).toBe(name);
    }
    const resolved = resolveTools("worker", { deny: ["oc_subagents"] });
    expect(resolved.deny).toContain("oc_subagents");
    expect(resolved.deny).not.toContain("subagents");
  });
});

describe("a name that is no spelling of a tool", () => {
  it("is read as written, even when it is a key every object inherits", () => {
    // An own-key lookup: `TOOL_NAME_ALIASES.constructor` is `Object`, which the
    // group merge would have written into the resolved policy.
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(currentToolName(name)).toBe(name);
      expect(normalizeToolName(name)).toBe(name.toLowerCase());
    }
    expect(resolveTools("worker", { deny: ["constructor"] }).deny).toContain("constructor");
  });
});
