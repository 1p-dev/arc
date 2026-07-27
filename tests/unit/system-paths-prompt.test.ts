import { describe, expect, it } from "vitest";

import { buildSystemPathPromptSections } from "../../plugin/src/system-paths-prompt.js";

describe("cache-ordered system paths", () => {
  it("keeps host paths identical while isolating each agent workspace path", () => {
    const common = {
      stateDir: "/data/state",
      configFile: "/data/state/openclaw.json",
      publicUrl: "https://easy.example",
      toolsDir: "/data/state/tools",
      showPersistenceNote: true,
    };
    const main = buildSystemPathPromptSections({
      ...common,
      workspaceDir: "/data/state/workspaces/main",
    });
    const general = buildSystemPathPromptSections({
      ...common,
      workspaceDir: "/data/state/workspaces/general",
    });

    expect(main.shared).toBe(general.shared);
    expect(main.shared).toContain("## System paths");
    expect(main.shared).toContain("/data/state/openclaw.json");
    expect(main.shared).toContain("https://easy.example");
    expect(main.shared).toContain("platform-managed skill and credential locations");
    expect(main.shared).toContain("If a required file is missing");
    expect(main.shared).toContain("never keep using a legacy path");
    expect(main.shared).not.toContain("skills/ + skill-data/");
    expect(main.shared).not.toContain("/data/state/workspaces/main");
    expect(main.shared).not.toContain("/data/state/workspaces/general");
    expect(main.agentSpecific).toContain("/data/state/workspaces/main");
    expect(general.agentSpecific).toContain("/data/state/workspaces/general");
    expect(main.agentSpecific).not.toBe(general.agentSpecific);
  });

  it("labels a config path outside the state directory as an override", () => {
    const result = buildSystemPathPromptSections({
      stateDir: "/state",
      configFile: "/config/openclaw.json",
      workspaceDir: "/workspaces/assistant",
    });

    expect(result.shared).toContain("explicit override via OPENCLAW_CONFIG_PATH");
  });
});
