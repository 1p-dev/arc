import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { listGatewayAgentsBasic } from "./agent-list.js";

const originalStateDir = process.env.PLAYER_ONE_STATE_DIR;

afterEach(() => {
  if (originalStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = originalStateDir;
  }
});

describe("listGatewayAgentsBasic", () => {
  it("does not treat an agent directory as registration", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-agent-authority-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    fs.mkdirSync(path.join(stateDir, "agents", "ghost"), { recursive: true });

    const result = listGatewayAgentsBasic({} as PlayerOneConfig);

    expect(result.agents.map((agent) => agent.id)).toEqual(["main"]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
});
