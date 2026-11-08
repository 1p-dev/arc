import { describe, expect, it } from "vitest";

import {
  COORDINATOR_TOOLS,
  MAIN_EXTRA_TOOLS,
  SANDBOX_BUILTINS,
  SUPPORT_TOOLS,
  WORKER_TOOLS,
} from "player-one/plugin-sdk/tool-policy";
import { resolveTools } from "player-one/plugin-sdk/tool-policy";
import { TOOLS_ANY_ACTIVE } from "player-one/plugin-sdk/tool-policy";
import { getEffectiveToolsConfig, type PromptConfig } from "../../runtime/src/agents/prompt-config/config.js";
import { getTool } from "../../runtime/src/agents/tools/registry/catalog.js";

const EMPTY_CONFIG: PromptConfig = {
  version: 2,
  basePrompt: { mode: "custom" },
  bootstrap: { standard: {}, custom: [] },
  plugin: { jobContext: false, skillPreload: false },
  tools: { forceLoaded: [], hinted: [] },
};

describe("timer tool policy", () => {
  it("allows timer to every ordinary role, which loads it by name", () => {
    for (const tools of [TOOLS_ANY_ACTIVE, MAIN_EXTRA_TOOLS, COORDINATOR_TOOLS, WORKER_TOOLS, SUPPORT_TOOLS]) {
      expect(tools).toContain("timer");
    }
    // 2026-11-07 (Frank): the lean kernel force-loads context_search, tools_load
    // and skills_load only, and adds no universal tools, so timer is allowed but
    // no longer on an ordinary agent's tools field every turn. It costs one
    // tools_load (nano-tool-list names it).
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "main").forceLoaded).not.toContain("timer");
    expect(getTool("timer")?.source).toBe("player-one");
  });

  it("keeps timer off a sandboxed agent (operator ruling, 2026-10-20)", () => {
    // Its callbacks are paid turns a public visitor could schedule, and its
    // system message comes back as a system entry.
    expect(SANDBOX_BUILTINS).not.toContain("timer");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "support-1", true).forceLoaded).not.toContain("timer");
    // Even a stored prompt config that still names it.
    const stale = { ...EMPTY_CONFIG, tools: { forceLoaded: ["read", "timer"], hinted: [] } };
    expect(getEffectiveToolsConfig(stale, "support-1", true).forceLoaded).not.toContain("timer");
  });

  it("keeps timer out of Engram and passthrough", () => {
    expect(resolveTools("engram").allow ?? []).toEqual([]);
    expect(resolveTools("passthrough").deny).toContain("*");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "engram").forceLoaded).not.toContain("timer");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "passthrough").forceLoaded).not.toContain("timer");
  });
});
