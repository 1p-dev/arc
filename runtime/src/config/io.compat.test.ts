import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { VERSION } from "../version.js";
import { createConfigIO } from "./io.js";
import { parsePlayerOneVersion } from "./version.js";

async function withTempHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-config-"));
  try {
    await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

async function writeConfig(home: string, dirname: ".1p", port: number, filename: string = "1p.json") {
  const dir = path.join(home, dirname);
  await fs.mkdir(dir, { recursive: true });
  const configPath = path.join(dir, filename);
  await fs.writeFile(configPath, JSON.stringify({ gateway: { port } }, null, 2));
  return configPath;
}

function createIoForHome(home: string, env: NodeJS.ProcessEnv = {} as NodeJS.ProcessEnv) {
  return createConfigIO({
    env,
    homedir: () => home,
  });
}

describe("config io paths", () => {
  it("uses ~/.1p/1p.json when config exists", async () => {
    await withTempHome(async (home) => {
      const configPath = await writeConfig(home, ".1p", 19001);
      const io = createIoForHome(home);
      expect(io.configPath).toBe(configPath);
      expect(io.loadConfig().gateway?.port).toBe(19001);
    });
  });

  it("defaults to ~/.1p/1p.json when config is missing (fresh install)", async () => {
    // Fresh installs are born on the Player One names (amended 1.1 ruling,
    // 03652c89d); the existing-install case above keeps pinning that a real
    // ~/.1p/1p.json always wins.
    await withTempHome(async (home) => {
      const io = createIoForHome(home);
      expect(io.configPath).toBe(path.join(home, ".1p", "1p.json"));
    });
  });

  it("uses PLAYER_ONE_HOME for default config path", async () => {
    await withTempHome(async (home) => {
      const io = createConfigIO({
        env: { PLAYER_ONE_HOME: path.join(home, "svc-home") } as NodeJS.ProcessEnv,
        homedir: () => path.join(home, "ignored-home"),
      });
      // The barren svc-home resolves the Player One names (fresh-install default,
      // 03652c89d); the pin's subject is that PLAYER_ONE_HOME steers the location,
      // not the ignored homedir.
      expect(io.configPath).toBe(path.join(home, "svc-home", ".1p", "1p.json"));
    });
  });

  it("honors explicit PLAYER_ONE_CONFIG_PATH override", async () => {
    await withTempHome(async (home) => {
      const customPath = await writeConfig(home, ".1p", 20002, "custom.json");
      const io = createIoForHome(home, { PLAYER_ONE_CONFIG_PATH: customPath } as NodeJS.ProcessEnv);
      expect(io.configPath).toBe(customPath);
      expect(io.loadConfig().gateway?.port).toBe(20002);
    });
  });

  it("normalizes safe-bin config entries at config load time", async () => {
    await withTempHome(async (home) => {
      const configDir = path.join(home, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      const configPath = path.join(configDir, "1p.json");
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            tools: {
              exec: {
                safeBinTrustedDirs: [" /custom/bin ", "", "/custom/bin", "/agent/bin"],
                safeBinProfiles: {
                  " MyFilter ": {
                    allowedValueFlags: ["--limit", " --limit ", ""],
                  },
                },
              },
            },
            agents: {
              list: [
                {
                  id: "ops",
                  tools: {
                    exec: {
                      safeBinTrustedDirs: [" /ops/bin ", "/ops/bin"],
                      safeBinProfiles: {
                        " Custom ": {
                          deniedFlags: ["-f", " -f ", ""],
                        },
                      },
                    },
                  },
                },
              ],
            },
          },
          null,
          2,
        ),
        "utf-8",
      );
      const io = createIoForHome(home);
      expect(io.configPath).toBe(configPath);
      const cfg = io.loadConfig();
      expect(cfg.tools?.exec?.safeBinProfiles).toEqual({
        myfilter: {
          allowedValueFlags: ["--limit"],
        },
      });
      expect(cfg.tools?.exec?.safeBinTrustedDirs).toEqual(["/custom/bin", "/agent/bin"]);
      expect(cfg.agents?.list?.[0]?.tools?.exec?.safeBinProfiles).toEqual({
        custom: {
          deniedFlags: ["-f"],
        },
      });
      expect(cfg.agents?.list?.[0]?.tools?.exec?.safeBinTrustedDirs).toEqual(["/ops/bin"]);
    });
  });

  it("logs invalid config path details and throws on invalid config", async () => {
    await withTempHome(async (home) => {
      const configDir = path.join(home, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      const configPath = path.join(configDir, "1p.json");
      await fs.writeFile(configPath, JSON.stringify({ gateway: { port: "not-a-number" } }, null, 2));

      const logger = {
        warn: vi.fn(),
        error: vi.fn(),
      };

      const io = createConfigIO({
        env: {} as NodeJS.ProcessEnv,
        homedir: () => home,
        logger,
      });

      expect(() => io.loadConfig()).toThrow(/Invalid config/);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(`Invalid config at ${configPath}:\\n`));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("- gateway.port:"));
    });
  });

  it("does not warn when config was last touched by a same-base correction publish", async () => {
    const parsedVersion = parsePlayerOneVersion(VERSION);
    if (!parsedVersion) {
      throw new Error(`Unable to parse VERSION: ${VERSION}`);
    }
    const touchedVersion = `${parsedVersion.major}.${parsedVersion.minor}.${parsedVersion.patch}-${(parsedVersion.revision ?? 0) + 1}`;

    await withTempHome(async (home) => {
      const configDir = path.join(home, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      const configPath = path.join(configDir, "1p.json");
      await fs.writeFile(configPath, JSON.stringify({ meta: { lastTouchedVersion: touchedVersion } }, null, 2));

      const logger = {
        warn: vi.fn(),
        error: vi.fn(),
      };

      const io = createConfigIO({
        env: {} as NodeJS.ProcessEnv,
        homedir: () => home,
        logger,
      });

      io.loadConfig();

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Config was last written by a newer Player One"));
      expect(io.configPath).toBe(configPath);
    });
  });

  it("does not warn for same-base prerelease configs when current version is newer", async () => {
    const parsedVersion = parsePlayerOneVersion(VERSION);
    if (!parsedVersion) {
      throw new Error(`Unable to parse VERSION: ${VERSION}`);
    }
    const touchedVersion = `${parsedVersion.major}.${parsedVersion.minor}.${parsedVersion.patch}-beta.1`;

    await withTempHome(async (home) => {
      const configDir = path.join(home, ".1p");
      await fs.mkdir(configDir, { recursive: true });
      const configPath = path.join(configDir, "1p.json");
      await fs.writeFile(configPath, JSON.stringify({ meta: { lastTouchedVersion: touchedVersion } }, null, 2));

      const logger = {
        warn: vi.fn(),
        error: vi.fn(),
      };

      const io = createConfigIO({
        env: {} as NodeJS.ProcessEnv,
        homedir: () => home,
        logger,
      });

      io.loadConfig();

      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining("Config was last written by a newer Player One"));
      expect(io.configPath).toBe(configPath);
    });
  });
});
