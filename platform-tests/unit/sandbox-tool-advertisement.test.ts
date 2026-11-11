import { afterEach, describe, expect, it } from "vitest";

import { SANDBOX_BUILTINS } from "player-one/plugin-sdk/tool-policy";
import { TOOLS_JAILED_KERNEL } from "../../runtime/src/agents/agent-profiles/layers.js";
import {
  getDefaultForceLoadedTools,
  getEffectiveToolsConfig,
  TOOLS_DISCOVERY_KERNEL,
  type PromptConfig,
} from "../../runtime/src/agents/prompt-config/config.js";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import type { DynamicToolDefinition } from "../../runtime/src/agents/tools/dynamic/schema.js";

// Minimal defs -- only the fields the catalogue's targeting reads.
function def(name: string, extra: Partial<DynamicToolDefinition>): DynamicToolDefinition {
  return {
    name,
    description: name,
    input_schema: { type: "object", properties: {} },
    impl: { kind: "http", method: "GET", url: "https://example.com/x" },
    response: { fields: [] },
    createdAt: "2026-07-02T00:00:00Z",
    createdBy: "main",
    version: 1,
    ...extra,
  } as DynamicToolDefinition;
}

const emptyConfig: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: {}, custom: [] },
  plugin: { jobContext: false, skillPreload: false },
  tools: { forceLoaded: [], hinted: [] },
};

afterEach(() => setCatalogue([]));

describe("sandbox dynamic-tool advertisement (getEffectiveToolsConfig)", () => {
  it("advertises targeted sandbox_ dynamics to the jailed agent every turn", () => {
    setCatalogue([
      def("sandbox_calendar_freebusy", { availableToAgents: ["jailbot"] }),
      def("sandbox_group_wide", { availableToGroups: ["support"] }),
    ]);
    const eff = getEffectiveToolsConfig(emptyConfig, "jailbot", true);
    // The jail floor still rides (a sandboxed agent has no tools_load, so
    // hot-registered + allowlisted but unadvertised = uncallable).
    expect(eff.forceLoaded).toContain("read");
    expect(eff.forceLoaded).toContain("sandbox_calendar_freebusy");
    expect(eff.forceLoaded).toContain("sandbox_group_wide");
    expect(eff.hinted).toEqual([]);
  });

  it("never advertises dynamics targeted at OTHER agents, or un-prefixed ones", () => {
    setCatalogue([
      def("sandbox_other_agents_tool", { availableToAgents: ["someone-else"] }),
      def("unprefixed_tool", { availableToAgents: ["jailbot"] }),
    ]);
    const eff = getEffectiveToolsConfig(emptyConfig, "jailbot", true);
    expect(eff.forceLoaded).not.toContain("sandbox_other_agents_tool");
    expect(eff.forceLoaded).not.toContain("unprefixed_tool");
  });

  it("does not change non-sandbox agents (they load dynamics via tools_load)", () => {
    setCatalogue([def("sandbox_calendar_freebusy", { availableToAgents: ["worker-1"] })]);
    const eff = getEffectiveToolsConfig(emptyConfig, "worker-1", false);
    expect(eff.forceLoaded).not.toContain("sandbox_calendar_freebusy");
  });
});

describe("jailed load list (TOOLS_JAILED_KERNEL)", () => {
  it("is the whole jail-safe floor, so nothing is reachable but unadvertised", () => {
    for (const tool of SANDBOX_BUILTINS) {
      expect(TOOLS_JAILED_KERNEL).toContain(tool);
    }
    expect(getDefaultForceLoadedTools("sandbox")).toEqual(TOOLS_JAILED_KERNEL);
  });

  it("is independent of the discovery kernel -- a jail has no loader to follow", () => {
    for (const loader of ["tools_load", "tools_search", "skills_load", "context_search"]) {
      expect(TOOLS_JAILED_KERNEL).not.toContain(loader);
    }
    // Changing one list must never move the other.
    expect(TOOLS_JAILED_KERNEL).not.toEqual(TOOLS_DISCOVERY_KERNEL);
  });
});
