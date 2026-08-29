import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../plugin/src/conversation-modes.js", () => ({
  shouldUseSpeakBackMode: () => false,
  SPEAK_BACK_TOOL: "audio_say",
}));

import { SessionStore, resolveStorePath } from "easy/plugin-sdk/config-runtime";
import { listToolsets } from "easy/plugin-sdk/easy-tool-registry";
import {
  getDefaultConfig,
  getEffectiveToolsConfig,
  inferPromptConfigRoleHint,
  writePromptConfig,
} from "../../easyclaw/src/agents/prompt-config/config.js";
import { createToolsListTool } from "../../plugin/src/tools/tools-list.js";

/**
 * Chunk 07 stage two characterisation: tools_list, the read-only view of the
 * agent's tool visibility config. Stays in the plugin this stage (it binds
 * prompt-config); pinned so the later move is a pure move.
 */

const AGENT = "zz-tlc-lister";
const SESSION = `agent:${AGENT}:list`;

let directory: string;
let workspace: string;
let previousStateDir: string | undefined;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "tools-list-contract-"));
  workspace = path.join(directory, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  process.env.OPENCLAW_STATE_DIR = directory;
  await SessionStore.mutate(resolveStorePath(undefined, { agentId: AGENT }), SESSION, () => ({
    sessionId: "tlc",
    updatedAt: Date.now(),
    loadedTools: ["zz_b", "zz_a"],
  }));
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("tools_list", () => {
  it("refuses without a workspace", async () => {
    const result: Record<string, any> = await createToolsListTool(undefined, AGENT, SESSION).execute("c", {}, {});
    expect(result).toMatchObject({ status: "error", error: "no_workspace" });
  });

  it("reports empty overrides, the effective role defaults, sorted session loads and every toolset", async () => {
    const result: Record<string, any> = await createToolsListTool(workspace, AGENT, SESSION).execute("c", {}, {});
    const role = inferPromptConfigRoleHint({ agentId: AGENT });
    expect(result).toEqual({
      status: "ok",
      agent: AGENT,
      configured: { forceLoaded: [], hinted: [] },
      effective: getEffectiveToolsConfig(getDefaultConfig(role), AGENT, false),
      sessionPromoted: ["zz_a", "zz_b"],
      toolsets: listToolsets().map((set) => ({
        id: set.id,
        label: set.label,
        description: set.description,
        toolCount: set.tools.length,
      })),
      notes: [
        "configured = explicit overrides on disk (prompt-config.json:tools).",
        "effective = configured ?? role defaults; this is what gets rendered.",
        "sessionPromoted = added via tools_load; lost on session end / restart.",
        "Call tools_manage to change configured. Call tools_load for a session-only change.",
      ],
    });
  });

  it("reports the explicit overrides on disk as configured, and lets them drive effective", async () => {
    const config = getDefaultConfig("worker");
    config.tools = { forceLoaded: ["read"], hinted: ["web_search"] };
    await writePromptConfig(workspace, config);
    const result: Record<string, any> = await createToolsListTool(workspace, AGENT, SESSION).execute("c", {}, {});
    expect(result.configured).toEqual({ forceLoaded: ["read"], hinted: ["web_search"] });
    expect(result.effective).toEqual(getEffectiveToolsConfig(config, AGENT, false));
    expect((result.effective as { forceLoaded: string[] }).forceLoaded).toContain("read");
  });

  it("reads the session from the call ctx before the registration key, and shows no loads without one", async () => {
    const other = `agent:${AGENT}:other`;
    const result: Record<string, any> = await createToolsListTool(workspace, AGENT, SESSION).execute("c", {}, { sessionKey: other });
    expect(result.sessionPromoted).toEqual([]);
    const none: Record<string, any> = await createToolsListTool(workspace, AGENT, undefined).execute("c", {}, {});
    expect(none.sessionPromoted).toEqual([]);
  });
});
