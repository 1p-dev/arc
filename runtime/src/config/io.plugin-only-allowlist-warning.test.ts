import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConfigIO, resetPluginOnlyAllowlistWarningsForTests } from "./io.js";

describe("config load warns once on plugin-only tool allowlists (S2-12a)", () => {
  let tempDir = "";

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-plugin-only-allow-"));
    resetPluginOnlyAllowlistWarningsForTests();
  });

  afterEach(() => {
    resetPluginOnlyAllowlistWarningsForTests();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("logs one clear warning per scope when allow names no core tools and stays silent for core or wildcard allowlists", () => {
    const configPath = path.join(tempDir, "1p.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        tools: { allow: ["my_plugin_tool"] },
        agents: {
          list: [
            { id: "plugin-only", tools: { allow: ["group:plugins"] } },
            { id: "with-core", tools: { allow: ["read", "my_plugin_tool"] } },
            { id: "wildcard", tools: { allow: ["*"] } },
          ],
        },
      }),
      "utf8",
    );

    const warn = vi.fn();
    const io = createConfigIO({
      configPath,
      env: { PLAYER_ONE_STATE_DIR: tempDir, PLAYER_ONE_AGENT_FILES: "0" },
      logger: { error: vi.fn(), warn },
    });

    io.loadConfig();
    io.loadConfig();

    const messages = warn.mock.calls.map(([msg]) => String(msg));
    const allowlistWarnings = messages.filter((msg) => msg.includes("names no core tools"));
    expect(allowlistWarnings).toHaveLength(2);
    expect(allowlistWarnings[0]).toContain('Config "tools.allow" names no core tools (my_plugin_tool)');
    expect(allowlistWarnings[0]).toContain("enforced strictly");
    expect(allowlistWarnings[0]).toContain("alsoAllow");
    expect(allowlistWarnings[1]).toContain(
      'Config "agents.plugin-only.tools.allow" names no core tools (group:plugins)',
    );
  });
});
