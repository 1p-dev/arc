import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createConfigIO,
  DEFAULT_GATEWAY_PORT,
  resolveConfigPathCandidate,
  resolveGatewayPort,
  resolveIsNixMode,
  resolveStateDir,
} from "./config.js";
import { withTempHome, withTempHomeConfig } from "./test-helpers.js";

function envWith(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  // Hermetic env: don't inherit process.env because other tests may mutate it.
  return { ...overrides };
}

/**
 * A home with NOTHING in it, which `withTempHome` is not: that helper creates
 * `<home>/.openclaw/agents/main/sessions`, so the ladder keeps answering the
 * old name under it. That is the right fixture for an existing install and the
 * wrong one for the two fresh-install defaults below.
 */
async function withFreshHome<T>(run: (home: string) => Promise<T>): Promise<T> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "easy-fresh-home-"));
  try {
    return await run(home);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
}

function loadConfigForHome(home: string) {
  return createConfigIO({
    env: envWith({ EASY_HOME: home }),
    homedir: () => home,
  }).loadConfig();
}

async function withLoadedConfigForHome(
  config: unknown,
  run: (cfg: ReturnType<typeof loadConfigForHome>) => Promise<void> | void,
) {
  await withTempHomeConfig(config, async ({ home }) => {
    const cfg = loadConfigForHome(home);
    await run(cfg);
  });
}

describe("Nix integration (U3, U5, U9)", () => {
  describe("U3: isNixMode env var detection", () => {
    it("isNixMode is false when OPENCLAW_NIX_MODE is not set", () => {
      expect(resolveIsNixMode(envWith({ OPENCLAW_NIX_MODE: undefined }))).toBe(false);
    });

    it("isNixMode is false when OPENCLAW_NIX_MODE is empty", () => {
      expect(resolveIsNixMode(envWith({ OPENCLAW_NIX_MODE: "" }))).toBe(false);
    });

    it("isNixMode is false when OPENCLAW_NIX_MODE is not '1'", () => {
      expect(resolveIsNixMode(envWith({ OPENCLAW_NIX_MODE: "true" }))).toBe(false);
    });

    it("isNixMode is true when OPENCLAW_NIX_MODE=1", () => {
      expect(resolveIsNixMode(envWith({ OPENCLAW_NIX_MODE: "1" }))).toBe(true);
    });
  });

  // U5 is the Nix packaging story, and Nix drives paths by setting
  // EASY_CONFIG_PATH / EASY_STATE_DIR explicitly -- those two override cases
  // are untouched by the naming flip and stay exactly as they were. The
  // *default* cases below are not Nix-specific at all: OPENCLAW_NIX_MODE never
  // reaches path resolution (it only steers uninstall/reset, the startup log
  // and the updater), so they exercise the ordinary ladder, which 03652c89d
  // ("feat(canon): [BEHAVIOUR] fresh installs are born on the Easy names")
  // flipped at its neither-exists end: a fresh home is born on `.easy` /
  // `easy.json`. An existing `.openclaw` still wins -- pinned at the end of
  // this block.
  describe("U5: CONFIG_PATH and STATE_DIR env var overrides", () => {
    // The two "when env not set" cases hand in their own home rather than
    // letting the resolver fall through to `os.homedir()`. Since 03652c89d the
    // ladder consults the FILESYSTEM, and `os.homedir()` under the batched unit
    // lane is the DEVELOPER'S OWN HOME, not the isolated one: that lane runs on
    // the threads pool (scripts/test-parallel.mjs, OPENCLAW_TEST_UNIT_DEFAULT_POOL
    // defaults to "threads"), a worker thread's `process.env` is a JS-side copy
    // the native `uv_os_homedir` never sees, and `test/test-env.ts` isolates
    // HOME by assigning to `process.env`. So these two read `~/.openclaw` on
    // this box and `.easy` in a forked run -- green alone, red in the gate,
    // measuring the machine rather than the code. Handing in the home removes
    // the ambient dependency in both pools.
    it("STATE_DIR defaults to ~/.easy on a fresh home when env not set", async () => {
      await withFreshHome(async (home) => {
        expect(resolveStateDir(envWith({ EASY_STATE_DIR: undefined }), () => home)).toBe(
          path.join(home, ".easy"),
        );
      });
    });

    it("STATE_DIR respects EASY_STATE_DIR override", () => {
      expect(resolveStateDir(envWith({ EASY_STATE_DIR: "/custom/state/dir" }))).toBe(
        path.resolve("/custom/state/dir"),
      );
    });

    it("STATE_DIR respects EASY_HOME when state override is unset", () => {
      const customHome = path.join(path.sep, "custom", "home");
      expect(
        resolveStateDir(envWith({ EASY_HOME: customHome, EASY_STATE_DIR: undefined })),
      ).toBe(path.join(path.resolve(customHome), ".easy"));
    });

    it("CONFIG_PATH defaults to EASY_HOME/.easy/easy.json", () => {
      const customHome = path.join(path.sep, "custom", "home");
      expect(
        resolveConfigPathCandidate(
          envWith({
            EASY_HOME: customHome,
            EASY_CONFIG_PATH: undefined,
            EASY_STATE_DIR: undefined,
          }),
        ),
      ).toBe(path.join(path.resolve(customHome), ".easy", "easy.json"));
    });

    it("CONFIG_PATH defaults to ~/.easy/easy.json on a fresh home when env not set", async () => {
      await withFreshHome(async (home) => {
        expect(
          resolveConfigPathCandidate(
            envWith({ EASY_CONFIG_PATH: undefined, EASY_STATE_DIR: undefined }),
            () => home,
          ),
        ).toBe(path.join(home, ".easy", "easy.json"));
      });
    });

    // The other end of the ladder, seeded rather than assumed: an install that
    // already has `~/.openclaw/openclaw.json` keeps both names for ever, which
    // is what makes the fresh default above safe to ship. The flip left this
    // branch with no direct pin on either resolver.
    it("STATE_DIR and CONFIG_PATH keep an existing ~/.openclaw install on the old names", async () => {
      await withTempHomeConfig({ gateway: { mode: "local" } }, async ({ home, configPath }) => {
        const env = envWith({
          EASY_HOME: home,
          EASY_CONFIG_PATH: undefined,
          EASY_STATE_DIR: undefined,
        });
        expect(resolveStateDir(env)).toBe(path.join(path.resolve(home), ".openclaw"));
        expect(resolveConfigPathCandidate(env)).toBe(configPath);
      });
    });

    it("CONFIG_PATH respects EASY_CONFIG_PATH override", () => {
      expect(
        resolveConfigPathCandidate(
          envWith({ EASY_CONFIG_PATH: "/nix/store/abc/openclaw.json" }),
        ),
      ).toBe(path.resolve("/nix/store/abc/openclaw.json"));
    });

    it("CONFIG_PATH expands ~ in EASY_CONFIG_PATH override", async () => {
      await withTempHome(async (home) => {
        expect(
          resolveConfigPathCandidate(
            envWith({ EASY_HOME: home, EASY_CONFIG_PATH: "~/.openclaw/custom.json" }),
            () => home,
          ),
        ).toBe(path.join(home, ".openclaw", "custom.json"));
      });
    });

    it("CONFIG_PATH uses STATE_DIR when only state dir is overridden", () => {
      expect(
        resolveConfigPathCandidate(
          envWith({ EASY_STATE_DIR: "/custom/state", OPENCLAW_TEST_FAST: "1" }),
          () => path.join(path.sep, "tmp", "easy-config-home"),
        ),
      ).toBe(path.join(path.resolve("/custom/state"), "openclaw.json"));
    });
  });

  describe("U5b: tilde expansion for config paths", () => {
    it("expands ~ in common path-ish config fields", async () => {
      await withTempHome(async (home) => {
        const configDir = path.join(home, ".openclaw");
        await fs.mkdir(configDir, { recursive: true });
        const pluginDir = path.join(home, "plugins", "demo-plugin");
        await fs.mkdir(pluginDir, { recursive: true });
        await fs.writeFile(
          path.join(pluginDir, "index.js"),
          'export default { id: "demo-plugin", register() {} };',
          "utf-8",
        );
        await fs.writeFile(
          path.join(pluginDir, "openclaw.plugin.json"),
          JSON.stringify(
            {
              id: "demo-plugin",
              configSchema: { type: "object", additionalProperties: false, properties: {} },
            },
            null,
            2,
          ),
          "utf-8",
        );
        await fs.writeFile(
          path.join(configDir, "openclaw.json"),
          JSON.stringify(
            {
              plugins: {
                load: {
                  paths: ["~/plugins/demo-plugin"],
                },
              },
              agents: {
                defaults: { workspace: "~/ws-default" },
                list: [
                  {
                    id: "main",
                    workspace: "~/ws-agent",
                    agentDir: "~/.openclaw/agents/main",
                    sandbox: { workspaceRoot: "~/sandbox-root" },
                  },
                ],
              },
              channels: {
                whatsapp: {
                  accounts: {
                    personal: {
                      authDir: "~/.openclaw/credentials/wa-personal",
                    },
                  },
                },
              },
            },
            null,
            2,
          ),
          "utf-8",
        );

        const cfg = loadConfigForHome(home);

        expect(cfg.plugins?.load?.paths?.[0]).toBe(path.join(home, "plugins", "demo-plugin"));
        expect(cfg.agents?.defaults?.workspace).toBe(path.join(home, "ws-default"));
        expect(cfg.agents?.list?.[0]?.workspace).toBe(path.join(home, "ws-agent"));
        expect(cfg.agents?.list?.[0]?.agentDir).toBe(
          path.join(home, ".openclaw", "agents", "main"),
        );
        expect(cfg.agents?.list?.[0]?.sandbox?.workspaceRoot).toBe(path.join(home, "sandbox-root"));
        expect(cfg.channels?.whatsapp?.accounts?.personal?.authDir).toBe(
          path.join(home, ".openclaw", "credentials", "wa-personal"),
        );
      });
    });
  });

  describe("U6: gateway port resolution", () => {
    it("uses default when env and config are unset", () => {
      expect(resolveGatewayPort({}, envWith({ OPENCLAW_GATEWAY_PORT: undefined }))).toBe(
        DEFAULT_GATEWAY_PORT,
      );
    });

    it("prefers OPENCLAW_GATEWAY_PORT over config", () => {
      expect(
        resolveGatewayPort(
          { gateway: { port: 19002 } },
          envWith({ OPENCLAW_GATEWAY_PORT: "19001" }),
        ),
      ).toBe(19001);
    });

    it("falls back to config when env is invalid", () => {
      expect(
        resolveGatewayPort(
          { gateway: { port: 19003 } },
          envWith({ OPENCLAW_GATEWAY_PORT: "nope" }),
        ),
      ).toBe(19003);
    });
  });

  describe("U9: telegram.tokenFile schema validation", () => {
    it("accepts config with only botToken", async () => {
      await withLoadedConfigForHome(
        {
          channels: { telegram: { botToken: "123:ABC" } },
        },
        async (cfg) => {
          expect(cfg.channels?.telegram?.botToken).toBe("123:ABC");
          expect(cfg.channels?.telegram?.tokenFile).toBeUndefined();
        },
      );
    });

    it("accepts config with only tokenFile", async () => {
      await withLoadedConfigForHome(
        {
          channels: { telegram: { tokenFile: "/run/agenix/telegram-token" } },
        },
        async (cfg) => {
          expect(cfg.channels?.telegram?.tokenFile).toBe("/run/agenix/telegram-token");
          expect(cfg.channels?.telegram?.botToken).toBeUndefined();
        },
      );
    });

    it("accepts config with both botToken and tokenFile", async () => {
      await withLoadedConfigForHome(
        {
          channels: {
            telegram: {
              botToken: "fallback:token",
              tokenFile: "/run/agenix/telegram-token",
            },
          },
        },
        async (cfg) => {
          expect(cfg.channels?.telegram?.botToken).toBe("fallback:token");
          expect(cfg.channels?.telegram?.tokenFile).toBe("/run/agenix/telegram-token");
        },
      );
    });
  });
});
