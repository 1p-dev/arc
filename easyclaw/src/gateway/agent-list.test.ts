import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { listGatewayAgentsBasic } from "./agent-list.js";

const originalStateDir = process.env.OPENCLAW_STATE_DIR;

afterEach(() => {
  if (originalStateDir === undefined) {
    delete process.env.OPENCLAW_STATE_DIR;
  } else {
    process.env.OPENCLAW_STATE_DIR = originalStateDir;
  }
});

describe("listGatewayAgentsBasic", () => {
  it("does not treat an agent directory as registration", () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-agent-authority-"));
    process.env.OPENCLAW_STATE_DIR = stateDir;
    fs.mkdirSync(path.join(stateDir, "agents", "ghost"), { recursive: true });

    const result = listGatewayAgentsBasic({} as OpenClawConfig);

    expect(result.agents).toEqual([{ id: "main", name: undefined }]);
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
});
