import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxFsBridge } from "../sandbox/fs-bridge.js";
import { createProtectedMediaSourceReadFile } from "./media-tool-shared.js";

describe("protected media source reads", () => {
  let rootDir = "";
  let stateDir = "";
  let workspaceDir = "";
  let protectedConfigPath = "";

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-protected-media-"));
    stateDir = path.join(rootDir, "state");
    workspaceDir = path.join(stateDir, "workspace");
    protectedConfigPath = path.join(workspaceDir, "gateway-config.json");
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(protectedConfigPath, "protected", "utf8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", protectedConfigPath);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it("allows an explicit workspace capability but not protected files inside it", async () => {
    const ordinaryPath = path.join(workspaceDir, "image.png");
    await fs.writeFile(ordinaryPath, "ordinary", "utf8");
    const readFile = createProtectedMediaSourceReadFile({
      localRoots: [workspaceDir],
    });

    await expect(readFile(ordinaryPath)).resolves.toEqual(Buffer.from("ordinary"));
    await expect(readFile(protectedConfigPath)).rejects.toThrow("Agent source blocked");
  });

  it("protects a custom agent directory even beneath a broad media root", async () => {
    const agentDir = path.join(rootDir, "agent-runtime");
    const authPath = path.join(agentDir, "auth-profiles.json");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.writeFile(authPath, "protected", "utf8");
    const readFile = createProtectedMediaSourceReadFile({
      localRoots: [rootDir],
      agentDir,
    });

    await expect(readFile(authPath)).rejects.toThrow("Agent source blocked");
  });

  it("validates a sandbox bridge host path before reading it", async () => {
    const bridgeReadFile = vi.fn(async () => Buffer.from("should not be read"));
    const bridge = {
      resolvePath: ({ filePath }: { filePath: string }) => ({
        hostPath: filePath === "." ? workspaceDir : protectedConfigPath,
        relativePath: filePath === "." ? "." : path.basename(protectedConfigPath),
        containerPath: filePath,
      }),
      readFile: bridgeReadFile,
      writeFile: vi.fn(),
      mkdirp: vi.fn(),
      remove: vi.fn(),
      rename: vi.fn(),
      stat: vi.fn(),
    } as unknown as SandboxFsBridge;
    const readFile = createProtectedMediaSourceReadFile({
      localRoots: [workspaceDir],
      sandbox: { root: workspaceDir, bridge },
    });

    await expect(readFile("gateway-config.json")).rejects.toThrow("Agent source blocked");
    expect(bridgeReadFile).not.toHaveBeenCalled();
  });
});
