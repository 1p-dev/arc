import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { imageResultFromFile } from "./common.js";

describe("agent-protected source paths", () => {
  let rootDir = "";
  let stateDir = "";
  let protectedConfigPath = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-protected-source-"));
    const rawStateDir = path.join(rootDir, "state");
    await fs.mkdir(rawStateDir, { recursive: true });
    stateDir = await fs.realpath(rawStateDir);
    const workspaceDir = path.join(stateDir, "workspace");
    protectedConfigPath = path.join(workspaceDir, "gateway-config.jsonl");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(protectedConfigPath, '{"protected":true}\n', "utf8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", protectedConfigPath);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it("blocks a protected path used as an image-result source", async () => {
    await expect(imageResultFromFile({ label: "test:protected", path: protectedConfigPath })).rejects.toThrow(
      "Agent source blocked",
    );
  });
});
