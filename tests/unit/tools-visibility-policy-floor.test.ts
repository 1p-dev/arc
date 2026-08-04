import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/conversation-modes.js", () => ({
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "speak_back",
}));

import { __clearAllowlistCache } from "../../plugin/src/agent-tool-allowlist";
import { getDefaultConfig } from "../../plugin/src/prompt-config";
import { recordPluginTool } from "../../plugin/src/tool-registry";
import { resolveToolVisibility } from "../../plugin/src/tools-visibility";

describe("tools_load visibility policy floor", () => {
  let directory: string;
  let previousConfigPath: string | undefined;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tools-visibility-floor-"));
    previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    process.env.OPENCLAW_CONFIG_PATH = path.join(directory, "openclaw.json");
    fs.writeFileSync(
      process.env.OPENCLAW_CONFIG_PATH,
      JSON.stringify({
        agents: {
          list: [
            {
              id: "scout",
              tools: {
                profile: "minimal",
                alsoAllow: ["context_search", "web_search", "web_fetch"],
              },
            },
          ],
        },
      }),
    );
    __clearAllowlistCache();
    recordPluginTool({
      name: "tools_load",
      description: "Load an allowed tool into this session",
    });
  });

  afterEach(() => {
    __clearAllowlistCache();
    if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("keeps tools_load in an ordinary minimal agent's a2a manifest", () => {
    const visibility = resolveToolVisibility(
      getDefaultConfig("worker"),
      "scout",
      "agent:scout:subagent:a2a-test",
    );

    expect(visibility.forceLoaded.map((tool) => tool.name)).toContain("tools_load");
  });
});
