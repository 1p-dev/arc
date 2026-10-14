import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSandboxWorkspaceShareTool } from "./workspace-share.js";

/**
 * `sandbox_workspace_share` refuses `not_sandboxed` for an agent that is not
 * jailed -- a grant to a non-jailed agent serves nothing, because the grant is
 * only ever read by the host-side proxy the jail forces it through.
 *
 * The gate asked whether a `sandbox` key was PRESENT (`if (!entry.sandbox)`),
 * so `sandbox: {mode: "off"}` -- the explicit opt-OUT marker -- walked
 * straight through it and was granted a share, while an agent with no sandbox
 * key at all was refused. Same defect class as issue #649, pointing the other
 * way: this one is permissive where the roster was restrictive.
 *
 * Driven through the real tool against a real config file. Only the config
 * path is redirected. The refusal happens before the workspace lookup, so
 * nothing here opens a database.
 */

let directory = "";
let configPath = "";
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;
let previousAgentFiles: string | undefined;

function writeConfig(agents: Array<Record<string, unknown>>): void {
  fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: agents } })}\n`);
}

type ToolReply = { ok?: boolean; error?: string; message?: string };

async function share(agentId: string): Promise<ToolReply> {
  // Caller "main": no ownership row is recorded, and an agent with no
  // recorded owner is owned by "main" by convention, so the owner gate passes
  // and the sandbox gate is what decides.
  const tool = createSandboxWorkspaceShareTool("main");
  const raw = await tool.execute("test", { agentId, workspaceId: "ws-1" });
  const text = (raw as { content?: Array<{ text?: string }> }).content?.[0]?.text;
  return JSON.parse(text ?? "{}") as ToolReply;
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-share-off-"));
  configPath = path.join(directory, "1p.json");
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  writeConfig([
    { id: "main", default: true },
    { id: "plain" },
    { id: "offblock", sandbox: { mode: "off" } },
    { id: "jailed", sandbox: { mode: "all" } },
  ]);
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_CONFIG_PATH", previousConfigPath],
    ["PLAYER_ONE_STATE_DIR", previousStateDir],
    ["PLAYER_ONE_AGENT_FILES", previousAgentFiles],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("sandbox_workspace_share sandbox gate", () => {
  it("refuses an agent with no sandbox key, by name", async () => {
    // The reference behaviour every opt-out spelling has to match. Passes
    // with the fix reverted, so it is the control rather than the pin.
    expect(await share("plain")).toMatchObject({
      error: "not_sandboxed",
      message: "agent 'plain' is not sandboxed",
    });
  });

  it("refuses an agent that explicitly opted out with mode off", async () => {
    // THE PIN. Against the unfixed gate this agent is treated as sandboxed and
    // the call proceeds past the refusal into the workspace lookup.
    expect(await share("offblock")).toMatchObject({
      error: "not_sandboxed",
      message: "agent 'offblock' is not sandboxed",
    });
  });

  it("still lets a genuinely sandboxed agent past the gate", async () => {
    // The positive control on the same fixture: a refusal test alone would
    // pass against a gate that refused everything, including the jail this
    // tool exists to serve. `ws-1` does not exist, so the tool gets as far as
    // the workspace lookup and stops there -- which is proof the sandbox gate
    // let it through.
    expect(await share("jailed")).toMatchObject({ error: "workspace_not_found" });
  });
});
