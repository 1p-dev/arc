import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const envLog = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) =>
      name === "env"
        ? { ...actual.createSubsystemLogger(name), warn: envLog.warn }
        : actual.createSubsystemLogger(name),
  };
});

const {
  __testing,
  isSetByStateDirDotEnv,
  loadDotEnv,
  loadDotEnvAtBoot,
  STATE_DIR_DOTENV_VAR_REFUSED_EVENT,
  STATE_DIR_DOTENV_VAR_WARN_EVENT,
} = await import("./dotenv.js");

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

describe("loadDotEnv host-only fixture switches", () => {
  // One per family the runtime reads outside vitest: the value an agent could
  // write into the state dir's .env, and the value the host sets itself.
  const FAMILIES = [
    { name: "PLAYER_ONE_DEV_FAKE_PROVIDER", fileValue: "1", hostValue: "1" },
    { name: "PLAYER_ONE_TEST_HARNESS_PROVIDER", fileValue: "1", hostValue: "1" },
    { name: "PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS", fileValue: "40001", hostValue: "40002" },
    {
      name: "PLAYER_ONE_TEST_ROUTING_DB",
      fileValue: "/tmp/agent-picked-routing.db",
      hostValue: "/tmp/host-routing.db",
    },
    {
      name: "PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL",
      fileValue: "http://127.0.0.1:40003/agent",
      hostValue: "http://127.0.0.1:40004/host",
    },
    { name: "PLAYER_ONE_TEST_FAST", fileValue: "1", hostValue: "1" },
    {
      name: "PLAYER_ONE_EXTRA_PROXY_HOSTS",
      fileValue: "extra.proxy.example",
      hostValue: "host.proxy.example",
    },
    {
      name: "NODE_TLS_REJECT_UNAUTHORIZED",
      fileValue: "0",
      hostValue: "1",
    },
  ] as const;

  afterEach(() => {
    __testing.forgetBootStateDir();
    __testing.resetReportedRefusals();
    envLog.warn.mockClear();
  });

  for (const { name, fileValue } of FAMILIES) {
    it(`never takes ${name} from the state dir's .env, at boot or on a later config read`, async () => {
      await withIsolatedEnvAndCwd(async () => {
        await withDotEnvFixture(async ({ stateDir }) => {
          await writeEnvFile(path.join(stateDir, ".env"), `${name}=${fileValue}\nORDINARY_KEY=from-state\n`);
          delete process.env[name];
          delete process.env.ORDINARY_KEY;

          loadDotEnvAtBoot({ quiet: true });
          expect(process.env[name], name).toBeUndefined();
          expect(process.env.ORDINARY_KEY).toBe("from-state");

          // Every config read re-reads the file (config/io.ts): a line added
          // after boot stays out too, in any case.
          await writeEnvFile(
            path.join(stateDir, ".env"),
            `${name}=${fileValue}\n${name.toLowerCase()}=${fileValue}\nORDINARY_KEY=from-state\n`,
          );
          loadDotEnv({ quiet: true });
          expect(process.env[name], name).toBeUndefined();
          expect(process.env[name.toLowerCase()], name.toLowerCase()).toBeUndefined();
        });
      });
    });
  }

  it("never takes them in a process that never booted through the CLI", async () => {
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        await writeEnvFile(path.join(stateDir, ".env"), FAMILIES.map((f) => `${f.name}=${f.fileValue}`).join("\n"));
        for (const { name } of FAMILIES) {
          delete process.env[name];
        }
        loadDotEnv({ quiet: true });
        for (const { name } of FAMILIES) {
          expect(process.env[name], name).toBeUndefined();
        }
      });
    });
  });

  it("keeps a value the process or unit environment set, and the file never replaces it", async () => {
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        await writeEnvFile(path.join(stateDir, ".env"), FAMILIES.map((f) => `${f.name}=${f.fileValue}`).join("\n"));
        for (const { name, hostValue } of FAMILIES) {
          process.env[name] = hostValue;
        }
        loadDotEnvAtBoot({ quiet: true });
        loadDotEnv({ quiet: true });
        for (const { name, hostValue } of FAMILIES) {
          expect(process.env[name], name).toBe(hostValue);
          expect(isSetByStateDirDotEnv(name), name).toBe(false);
        }
      });
    });
  });

  it("logs each refused name once, never its value", async () => {
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        await writeEnvFile(path.join(stateDir, ".env"), FAMILIES.map((f) => `${f.name}=${f.fileValue}`).join("\n"));
        for (const { name } of FAMILIES) {
          delete process.env[name];
        }
        loadDotEnvAtBoot({ quiet: true });
        loadDotEnv({ quiet: true });

        const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === STATE_DIR_DOTENV_VAR_REFUSED_EVENT);
        const refusedNames = refusals.map(([, meta]) => meta?.name);
        expect(refusedNames).toHaveLength(FAMILIES.length);
        expect(new Set(refusedNames)).toEqual(new Set(FAMILIES.map((f) => f.name)));
        const logged = JSON.stringify(envLog.warn.mock.calls);
        for (const { fileValue } of FAMILIES.filter((f) => f.fileValue !== "1" && f.fileValue !== "0")) {
          expect(logged).not.toContain(fileValue);
        }
      });
    });
  });

  it("warns once without value while preserving legacy proxy/voice settings in state-dir .env", async () => {
    await withIsolatedEnvAndCwd(async () => {
      await withDotEnvFixture(async ({ stateDir }) => {
        await writeEnvFile(
          path.join(stateDir, ".env"),
          "HTTPS_PROXY=http://proxy.internal:8080\nPLAYER_ONE_VOICE_BASE_URL=https://voice.internal\n",
        );
        delete process.env.HTTPS_PROXY;
        delete process.env.PLAYER_ONE_VOICE_BASE_URL;

        loadDotEnvAtBoot({ quiet: true });
        loadDotEnv({ quiet: true });

        expect(process.env.HTTPS_PROXY).toBe("http://proxy.internal:8080");
        expect(process.env.PLAYER_ONE_VOICE_BASE_URL).toBe("https://voice.internal");
        const warns = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === STATE_DIR_DOTENV_VAR_WARN_EVENT);
        expect(new Set(warns.map(([, meta]) => meta?.name))).toEqual(
          new Set(["HTTPS_PROXY", "PLAYER_ONE_VOICE_BASE_URL"]),
        );
        const logged = JSON.stringify(envLog.warn.mock.calls);
        expect(logged).not.toContain("proxy.internal");
        expect(logged).not.toContain("voice.internal");
      });
    });
  });
});
