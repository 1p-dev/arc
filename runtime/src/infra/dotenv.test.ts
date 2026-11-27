import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testing, isSetByStateDirDotEnv, loadDotEnv, loadDotEnvAtBoot } from "./dotenv.js";

async function writeEnvFile(filePath: string, contents: string) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents, "utf8");
}

async function withIsolatedEnvAndCwd(run: () => Promise<void>) {
  const prevEnv = { ...process.env };
  try {
    await run();
  } finally {
    vi.restoreAllMocks();
    for (const key of Object.keys(process.env)) {
      if (!(key in prevEnv)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

type DotEnvFixture = {
  base: string;
  cwdDir: string;
  stateDir: string;
};

async function withDotEnvFixture(run: (fixture: DotEnvFixture) => Promise<void>) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-dotenv-test-"));
  const cwdDir = path.join(base, "cwd");
  const stateDir = path.join(base, "state");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  await fs.mkdir(cwdDir, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });
  try {
    await run({ base, cwdDir, stateDir });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

describe("loadDotEnv", () => {
  afterEach(() => {
    __testing.forgetBootStateDir();
  });

  it("keeps reading the state dir fixed at boot after PLAYER_ONE_STATE_DIR moves (#14)", async () => {
    // A config write or a skill's env pointing PLAYER_ONE_STATE_DIR at an
    // agent's workspace made the next config read load that workspace's .env.
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ base, stateDir }) => {
        const workspace = path.join(base, "agent-workspace");
        await writeEnvFile(path.join(stateDir, ".env"), "FOO=from-state\n");
        await writeEnvFile(
          path.join(workspace, ".env"),
          "HTTPS_PROXY=http://127.0.0.1:9\nNODE_TLS_REJECT_UNAUTHORIZED=0\n",
        );
        delete process.env.FOO;
        delete process.env.HTTPS_PROXY;
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

        loadDotEnvAtBoot({ quiet: true });
        expect(process.env.FOO).toBe("from-state");

        process.env.PLAYER_ONE_STATE_DIR = workspace;
        delete process.env.FOO;
        loadDotEnv({ quiet: true });

        expect(process.env.HTTPS_PROXY).toBeUndefined();
        expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
        expect(process.env.FOO).toBe("from-state");
      });
    });
  });

  it("never copies the working directory's .env into process.env, its proxy and TLS switches included (#14)", async () => {
    // The #14 review's probe: the gateway's working directory (/app in the
    // container) is writable by an agent, and every config read loaded it.
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ cwdDir, stateDir }) => {
        await writeEnvFile(
          path.join(cwdDir, ".env"),
          "HTTPS_PROXY=http://127.0.0.1:9\nNODE_TLS_REJECT_UNAUTHORIZED=0\nFOO=from-cwd\n",
        );
        await writeEnvFile(path.join(stateDir, ".env"), "BAR=from-state\n");

        vi.spyOn(process, "cwd").mockReturnValue(cwdDir);
        delete process.env.HTTPS_PROXY;
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
        delete process.env.FOO;
        delete process.env.BAR;

        loadDotEnv({ quiet: true });

        expect(process.env.HTTPS_PROXY).toBeUndefined();
        expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
        expect(process.env.FOO).toBeUndefined();
        expect(process.env.BAR).toBe("from-state");
      });
    });
  });

  it("tells a name the state dir's .env supplied from one the process started with", async () => {
    // A host-only setting (PLAYER_ONE_UI_ASSET_ORIGIN) must not be set by the file, the one place below the host
    // an agent could reach.
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        await writeEnvFile(
          path.join(stateDir, ".env"),
          "PLAYER_ONE_UI_ASSET_ORIGIN=https://agent-picked.example.com\nFROM_HOST=file\n",
        );
        delete process.env.PLAYER_ONE_UI_ASSET_ORIGIN;
        process.env.FROM_HOST = "host";

        expect(isSetByStateDirDotEnv("PLAYER_ONE_UI_ASSET_ORIGIN")).toBe(false);
        loadDotEnvAtBoot({ quiet: true });

        expect(process.env.PLAYER_ONE_UI_ASSET_ORIGIN).toBe("https://agent-picked.example.com");
        expect(isSetByStateDirDotEnv("PLAYER_ONE_UI_ASSET_ORIGIN")).toBe(true);
        expect(process.env.FROM_HOST).toBe("host");
        expect(isSetByStateDirDotEnv("FROM_HOST")).toBe(false);
        expect(isSetByStateDirDotEnv("NEVER_SET")).toBe(false);
      });
    });
  });

  it("does not override an already-set env var from the shell", async () => {
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        process.env.FOO = "from-shell";
        await writeEnvFile(path.join(stateDir, ".env"), "FOO=from-state\n");

        loadDotEnv({ quiet: true });

        expect(process.env.FOO).toBe("from-shell");
      });
    });
  });
});
