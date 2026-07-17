import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as canvasTesting } from "./canvas-tool.js";
import { imageResultFromFile } from "./common.js";

describe("agent-protected source paths", () => {
  let rootDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let protectedConfigPath = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-protected-source-"));
    const rawStateDir = path.join(rootDir, "state");
    await fs.mkdir(rawStateDir, { recursive: true });
    stateDir = await fs.realpath(rawStateDir);
    workspaceDir = path.join(stateDir, "workspace");
    protectedConfigPath = path.join(workspaceDir, "gateway-config.jsonl");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(protectedConfigPath, '{"protected":true}\n', "utf8");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", protectedConfigPath);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it("allows canvas JSONL from the explicit state workspace", async () => {
    const jsonlPath = path.join(workspaceDir, "view.jsonl");
    await fs.writeFile(jsonlPath, '{"type":"text"}\n', "utf8");

    await expect(canvasTesting.readJsonlFromPath(jsonlPath)).resolves.toBe('{"type":"text"}\n');
  });

  it("blocks a protected config path used as canvas JSONL", async () => {
    await expect(canvasTesting.readJsonlFromPath(protectedConfigPath)).rejects.toThrow(
      "Agent source blocked",
    );
  });

  it("blocks a protected path used as an image-result source", async () => {
    await expect(
      imageResultFromFile({ label: "test:protected", path: protectedConfigPath }),
    ).rejects.toThrow("Agent source blocked");
  });
});
