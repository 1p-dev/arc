import { describe, expect, it } from "vitest";
import { stripPluginOnlyAllowlist, type PluginToolGroups } from "./tool-policy.js";

const pluginGroups: PluginToolGroups = {
  all: ["lobster", "workflow_tool"],
  byPlugin: new Map([["lobster", ["lobster", "workflow_tool"]]]),
};
const coreTools = new Set(["read", "write", "exec", "session_status"]);

describe("stripPluginOnlyAllowlist", () => {
  it("keeps allowlist restrictive when it only targets plugin tools", () => {
    const policy = stripPluginOnlyAllowlist({ allow: ["lobster"] }, pluginGroups, coreTools);
    expect(policy.policy?.allow).toEqual(["lobster"]);
    expect(policy.strippedAllowlist).toBe(false);
    expect(policy.unknownAllowlist).toEqual([]);
  });

  it("keeps allowlist restrictive when it only targets plugin groups", () => {
    const policy = stripPluginOnlyAllowlist({ allow: ["group:plugins"] }, pluginGroups, coreTools);
    expect(policy.policy?.allow).toEqual(["group:plugins"]);
    expect(policy.strippedAllowlist).toBe(false);
    expect(policy.unknownAllowlist).toEqual([]);
  });

  it('keeps allowlist when it uses "*"', () => {
    const policy = stripPluginOnlyAllowlist({ allow: ["*"] }, pluginGroups, coreTools);
    expect(policy.policy?.allow).toEqual(["*"]);
    expect(policy.unknownAllowlist).toEqual([]);
  });

  it("keeps allowlist when it mixes plugin and core entries", () => {
    const policy = stripPluginOnlyAllowlist({ allow: ["lobster", "read"] }, pluginGroups, coreTools);
    expect(policy.policy?.allow).toEqual(["lobster", "read"]);
    expect(policy.unknownAllowlist).toEqual([]);
  });

  it("keeps allowlist restrictive with unknown entries when no core tools match", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["lobster"] }, emptyPlugins, coreTools);
    expect(policy.policy?.allow).toEqual(["lobster"]);
    expect(policy.strippedAllowlist).toBe(false);
    expect(policy.unknownAllowlist).toEqual(["lobster"]);
  });

  it("keeps allowlist with core tools and reports unknown entries", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["read", "lobster"] }, emptyPlugins, coreTools);
    expect(policy.policy?.allow).toEqual(["read", "lobster"]);
    expect(policy.unknownAllowlist).toEqual(["lobster"]);
  });

  // The three verdicts. `unknownAllowlist` stays what it always was -- the
  // names nothing registers -- and is now the `unknown` subset of the fuller
  // answer rather than a bucket everything unmatched falls into (F10).
  it("calls a registered name absent from this construction registered, not unknown", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["read", "lobster"] }, emptyPlugins, coreTools, {
      registeredToolNames: () => new Set(["lobster"]),
    });
    expect(policy.unmatchedAllowlist).toEqual([{ name: "lobster", verdict: "registered" }]);
    expect(policy.unknownAllowlist).toEqual([]);
    // Classification never touches what the policy grants.
    expect(policy.policy?.allow).toEqual(["read", "lobster"]);
  });

  it("calls a registered owner-only name owner-only once the sender is not the owner", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const resolution = (ownerOnlyToolsDropped: boolean) =>
      stripPluginOnlyAllowlist({ allow: ["read", "connections"] }, emptyPlugins, coreTools, {
        registeredToolNames: () => new Set(["connections"]),
        ownerOnlyToolsDropped,
      });
    expect(resolution(true).unmatchedAllowlist).toEqual([{ name: "connections", verdict: "owner-only" }]);
    // The control: the same name, the same registry, the flag is the only
    // difference. Neither is ever the stale case.
    expect(resolution(false).unmatchedAllowlist).toEqual([{ name: "connections", verdict: "registered" }]);
    expect(resolution(true).unknownAllowlist).toEqual([]);
    expect(resolution(false).unknownAllowlist).toEqual([]);
  });

  it("keeps a name nothing registers as the stale case", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["read", "lobster"] }, emptyPlugins, coreTools, {
      // A registry that answers for something else: the finder works, and
      // `lobster` is genuinely absent from it rather than unlooked-for.
      registeredToolNames: () => new Set(["connections"]),
      ownerOnlyToolsDropped: true,
    });
    expect(policy.unmatchedAllowlist).toEqual([{ name: "lobster", verdict: "unknown" }]);
    expect(policy.unknownAllowlist).toEqual(["lobster"]);
  });

  it("classifies an unmatched entry as unknown when no registry is supplied", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["read", "lobster"] }, emptyPlugins, coreTools);
    expect(policy.unmatchedAllowlist).toEqual([{ name: "lobster", verdict: "unknown" }]);
    expect(policy.unknownAllowlist).toEqual(["lobster"]);
  });

  it("keeps a restrictive allowlist for a shipped core tool absent from this runtime", () => {
    const emptyPlugins: PluginToolGroups = { all: [], byPlugin: new Map() };
    const policy = stripPluginOnlyAllowlist({ allow: ["apply_patch"] }, emptyPlugins, coreTools);
    expect(policy.policy?.allow).toEqual(["apply_patch"]);
    expect(policy.unknownAllowlist).toEqual([]);
    expect(policy.strippedAllowlist).toBe(false);
  });
});
