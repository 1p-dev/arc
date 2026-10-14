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
  it("allows and advertises timer to every ordinary role, including sandbox", () => {
    for (const tools of [
      TOOLS_ANY_ACTIVE,
      MAIN_EXTRA_TOOLS,
      COORDINATOR_TOOLS,
      WORKER_TOOLS,
      SUPPORT_TOOLS,
      SANDBOX_BUILTINS,
    ]) {
      expect(tools).toContain("timer");
    }
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "main").forceLoaded).toContain("timer");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "support-1", true).forceLoaded).toContain("timer");
    expect(getTool("timer")?.source).toBe("player-one");
  });

  it("keeps timer out of Engram and passthrough", () => {
    expect(resolveTools("engram").allow ?? []).toEqual([]);
    expect(resolveTools("passthrough").deny).toContain("*");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "engram").forceLoaded).not.toContain("timer");
    expect(getEffectiveToolsConfig(EMPTY_CONFIG, "passthrough").forceLoaded).not.toContain("timer");
  });
});
