/**
 * The jail checks fail closed when the agent registry cannot be read (review
 * of the jail floor trim, 2026-10-20, note 2): a config that exists and does
 * not parse used to make every agent read as not jailed. Now such an agent's
 * jail status is `unknown`, its run gets no tools, the ruled-off tools refuse
 * it, and the cron drop, which destroys jobs, keeps its timers rather than
 * dropping on a guess.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildToolsPhaseResult } from "../prompt/tools-phase.js";
import { jailedAgentTimerDropReason } from "../sandbox/jailed-timers.js";
import { JAIL_STATUS_UNREADABLE_ALLOW } from "../tools/policy/turn-allow-list.js";
import { createTimerTool } from "../tools/timer-tool.js";
import { isThrownPlatformRefusal } from "../tools/tool-refusal.js";
import {
  invalidateAgentLocalResourcePrincipalCache,
  isAgentJailed,
  readAgentJailStatus,
} from "./local-resource-principal.js";

let directory = "";
let configPath = "";
const saved = {
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "jail-status-fail-closed-"));
  configPath = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  invalidateAgentLocalResourcePrincipalCache();
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  invalidateAgentLocalResourcePrincipalCache();
  fs.rmSync(directory, { recursive: true, force: true });
});

/** A config caught half-written: present, and not JSON. */
function corruptConfig(): void {
  fs.writeFileSync(configPath, '{"agents": {"list": [{"id": "shopbot", "sandbox": {"mo');
}

describe("an agent's jail status when the registry cannot be read", () => {
  it("is unknown, and the jail check says yes", () => {
    corruptConfig();
    expect(readAgentJailStatus("shopbot")).toBe("unknown");
    expect(isAgentJailed("shopbot")).toBe(true);
  });

  it("keeps the last good answer for an agent it had read, and is unknown for one it had not", () => {
    fs.writeFileSync(configPath, JSON.stringify({ agents: { list: [{ id: "scout", sandbox: { mode: "off" } }] } }));
    expect(readAgentJailStatus("scout")).toBe("not_jailed");
    corruptConfig();
    // Bump the cache key past the good read.
    fs.utimesSync(configPath, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
    expect(readAgentJailStatus("scout")).toBe("not_jailed");
    expect(readAgentJailStatus("newbot")).toBe("unknown");
  });

  it("is not jailed on a fresh install with nothing registered anywhere (the control)", () => {
    expect(fs.existsSync(configPath)).toBe(false);
    expect(readAgentJailStatus("main")).toBe("not_jailed");
    expect(isAgentJailed("main")).toBe(false);
  });

  it("gives the run no tools", async () => {
    corruptConfig();
    const workspaceDir = path.join(directory, "workspace");
    fs.mkdirSync(workspaceDir, { recursive: true });
    const result = await buildToolsPhaseResult({
      agentId: "shopbot",
      sessionKey: "agent:shopbot:telegram:direct:4711",
      runtimeConfig: {},
      ctx: { workspaceDir },
    });
    expect(result).toEqual({ tools: { allow: [...JAIL_STATUS_UNREADABLE_ALLOW] } });
  });

  it("refuses the ruled-off tools", async () => {
    corruptConfig();
    const callGatewayTool = vi.fn();
    const timer = createTimerTool(
      { agentSessionKey: "agent:shopbot:telegram:direct:4711", config: {} },
      { callGatewayTool: callGatewayTool as never },
    );
    let thrown: unknown;
    try {
      await timer.execute("call", { action: "list" });
    } catch (err) {
      thrown = err;
    }
    expect(isThrownPlatformRefusal(thrown)).toBe(true);
    expect(callGatewayTool).not.toHaveBeenCalled();
  });

  it("does not let the cron drop destroy a timer on a guess", () => {
    corruptConfig();
    const timer = {
      agentId: "shopbot",
      sessionKey: "agent:shopbot:telegram:direct:4711",
      sessionTarget: "session:agent:shopbot:telegram:direct:4711" as const,
      payload: { kind: "sessionInput" as const, systemMessage: "x", uiMessage: "y", maxRuns: 1 },
    };
    expect(jailedAgentTimerDropReason(timer)).toBeUndefined();
  });
});
