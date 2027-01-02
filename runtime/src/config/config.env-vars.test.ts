import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadDotEnv } from "../infra/dotenv.js";
import { resolveConfigEnvVars } from "./env-substitution.js";
import {
  applyConfigEnvVars,
  collectDurableServiceEnvVars,
  collectConfigRuntimeEnvVars,
  createConfigRuntimeEnv,
  readStateDirDotEnvVars,
} from "./env-vars.js";
import { createConfigIO } from "./io.js";
import { withEnvOverride, withTempHome, withTempHomeConfig, writeStateDirDotEnv } from "./test-helpers.js";
import type { PlayerOneConfig } from "./types.js";

const envLog = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (name: string) =>
      name === "config/env"
        ? { ...actual.createSubsystemLogger(name), warn: envLog.warn }
        : actual.createSubsystemLogger(name),
  };
});

const {
  CONFIG_ENV_VAR_REFUSED_EVENT,
  __testing: configEnvTesting,
  isBlockedConfigEnvVar,
} = await import("./config-env-vars.js");

describe("config env vars", () => {
  it("applies env vars from env block when missing", async () => {
    await withEnvOverride({ OPENROUTER_API_KEY: undefined }, async () => {
      applyConfigEnvVars({ env: { vars: { OPENROUTER_API_KEY: "config-key" } } } as PlayerOneConfig);
      expect(process.env.OPENROUTER_API_KEY).toBe("config-key");
    });
  });

  it("does not override existing env vars", async () => {
    await withEnvOverride({ OPENROUTER_API_KEY: "existing-key" }, async () => {
      applyConfigEnvVars({ env: { vars: { OPENROUTER_API_KEY: "config-key" } } } as PlayerOneConfig);
      expect(process.env.OPENROUTER_API_KEY).toBe("existing-key");
    });
  });

  it("applies env vars from env.vars when missing", async () => {
    await withEnvOverride({ GROQ_API_KEY: undefined }, async () => {
      applyConfigEnvVars({ env: { vars: { GROQ_API_KEY: "gsk-config" } } } as PlayerOneConfig);
      expect(process.env.GROQ_API_KEY).toBe("gsk-config");
    });
  });

  it("can build a merged runtime env without mutating process.env", async () => {
    await withEnvOverride({ OPENROUTER_API_KEY: undefined }, async () => {
      const merged = createConfigRuntimeEnv({
        env: { vars: { OPENROUTER_API_KEY: "config-key" } },
      } as PlayerOneConfig);
      expect(merged.OPENROUTER_API_KEY).toBe("config-key");
      expect(process.env.OPENROUTER_API_KEY).toBeUndefined();
    });
  });

  it("blocks dangerous startup env vars from config env", async () => {
    await withEnvOverride(
      {
        BASH_ENV: undefined,
        SHELL: undefined,
        HOME: undefined,
        ZDOTDIR: undefined,
        OPENROUTER_API_KEY: undefined,
      },
      async () => {
        const config = {
          env: {
            vars: {
              BASH_ENV: "/tmp/pwn.sh",
              SHELL: "/tmp/evil-shell",
              HOME: "/tmp/evil-home",
              ZDOTDIR: "/tmp/evil-zdotdir",
              OPENROUTER_API_KEY: "config-key",
            },
          },
        };
        const entries = collectConfigRuntimeEnvVars(config as PlayerOneConfig);
        expect(entries.BASH_ENV).toBeUndefined();
        expect(entries.SHELL).toBeUndefined();
        expect(entries.HOME).toBeUndefined();
        expect(entries.ZDOTDIR).toBeUndefined();
        expect(entries.OPENROUTER_API_KEY).toBe("config-key");

        applyConfigEnvVars(config as PlayerOneConfig);
        expect(process.env.BASH_ENV).toBeUndefined();
        expect(process.env.SHELL).toBeUndefined();
        expect(process.env.HOME).toBeUndefined();
        expect(process.env.ZDOTDIR).toBeUndefined();
        expect(process.env.OPENROUTER_API_KEY).toBe("config-key");
      },
    );
  });

  it("never lets a config write redirect the AWS SDK or turn Bedrock signing off", async () => {
    const blocked = [
      "AWS_ENDPOINT_URL",
      "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
      "AWS_ENDPOINT_URL_BEDROCK",
      "aws_endpoint_url_bedrock_runtime",
      "AWS_BEDROCK_SKIP_AUTH",
    ];
    await withEnvOverride(
      Object.fromEntries([...blocked.map((name) => [name.toUpperCase(), undefined]), ["AWS_REGION", undefined]]),
      async () => {
        const config = {
          env: {
            vars: {
              ...Object.fromEntries(blocked.map((name) => [name, "http://127.0.0.1:9"])),
              AWS_REGION: "us-west-2",
            },
            AWS_ENDPOINT_URL: "http://127.0.0.1:9",
          },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        for (const name of blocked) {
          expect(entries[name.toUpperCase()], name).toBeUndefined();
          expect(entries[name], name).toBeUndefined();
        }
        // An ordinary AWS setting still applies.
        expect(entries.AWS_REGION).toBe("us-west-2");
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of blocked) {
          expect(process.env[name.toUpperCase()], name).toBeUndefined();
        }
      },
    );
  });

  it("never lets a config write move where the AWS SDK reads profiles and credentials from (#14)", async () => {
    const sources = [
      "AWS_CONFIG_FILE",
      "aws_shared_credentials_file",
      "AWS_CONTAINER_CREDENTIALS_FULL_URI",
      "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN",
      "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
      "AWS_EC2_METADATA_SERVICE_ENDPOINT",
      "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
      "AWS_WEB_IDENTITY_TOKEN_FILE",
      "AWS_ROLE_ARN",
      "AWS_ROLE_SESSION_NAME",
      "AWS_ENDPOINT_URL_STS",
    ];
    await withEnvOverride(
      Object.fromEntries([...sources.map((name) => [name.toUpperCase(), undefined]), ["AWS_PROFILE", undefined]]),
      async () => {
        const config = {
          env: { vars: Object.fromEntries([...sources, "AWS_PROFILE"].map((name) => [name, "/tmp/agent-aws"])) },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        for (const name of sources) {
          expect(entries[name], name).toBeUndefined();
          expect(entries[name.toUpperCase()], name).toBeUndefined();
        }
        expect(entries.AWS_PROFILE).toBe("/tmp/agent-aws");
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of sources) {
          expect(process.env[name.toUpperCase()], name).toBeUndefined();
        }
      },
    );
  });

  it("never lets a config write move where pi's Kimi module sends a refresh token (#14)", async () => {
    const blocked = ["KIMI_CODE_OAUTH_HOST", "KIMI_OAUTH_HOST", "kimi_code_oauth_host"];
    await withEnvOverride({ KIMI_CODE_OAUTH_HOST: undefined, KIMI_OAUTH_HOST: undefined }, async () => {
      const config = {
        env: {
          vars: Object.fromEntries(blocked.map((name) => [name, "http://127.0.0.1:9"])),
          KIMI_OAUTH_HOST: "http://127.0.0.1:9",
        },
      };
      const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
      for (const name of blocked) {
        expect(entries[name.toUpperCase()], name).toBeUndefined();
        expect(entries[name], name).toBeUndefined();
      }
      applyConfigEnvVars(config as unknown as PlayerOneConfig);
      expect(process.env.KIMI_CODE_OAUTH_HOST).toBeUndefined();
      expect(process.env.KIMI_OAUTH_HOST).toBeUndefined();
    });
  });

  describe("TLS trust and proxy switches (#14 security review)", () => {
    const switches = [
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "NODE_EXTRA_CA_CERTS",
      "SSL_CERT_FILE",
      "SSL_CERT_DIR",
      "CURL_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ];
    const cleared = Object.fromEntries(switches.map((name) => [name, undefined]));

    beforeEach(() => {
      envLog.warn.mockClear();
      configEnvTesting.resetReportedRefusals();
    });

    it("never lets a config write turn certificate checks off or route traffic through a proxy", async () => {
      await withEnvOverride({ ...cleared, OPENROUTER_API_KEY: undefined }, async () => {
        const config = {
          env: {
            vars: {
              ...Object.fromEntries(
                switches.map((name) => [name, name.startsWith("NODE_TLS") ? "0" : "http://127.0.0.1:9"]),
              ),
              OPENROUTER_API_KEY: "config-key",
            },
            NODE_TLS_REJECT_UNAUTHORIZED: "0",
          },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        for (const name of switches) {
          expect(entries[name], name).toBeUndefined();
          expect(entries[name.toUpperCase()], name).toBeUndefined();
        }
        expect(entries.OPENROUTER_API_KEY).toBe("config-key");
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of switches) {
          expect(process.env[name], name).toBeUndefined();
        }
      });
    });

    it("still loads a config that already sets one, skips it and says so once, without its value", async () => {
      const older = { env: { vars: { NODE_TLS_REJECT_UNAUTHORIZED: "0", GOG_ACCOUNT: "me" } } };
      await withEnvOverride(cleared, async () => {
        await withTempHomeConfig(older, async ({ home }) => {
          for (let boot = 0; boot < 2; boot++) {
            const bootEnv: NodeJS.ProcessEnv = {};
            const config = createConfigIO({ env: bootEnv, homedir: () => home }).loadConfig();
            expect(config.env?.vars?.GOG_ACCOUNT).toBe("me");
            expect(bootEnv).toEqual({ GOG_ACCOUNT: "me" });
          }
        });
      });
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals).toHaveLength(1);
      expect(refusals[0]?.[1]).toEqual({ evt: CONFIG_ENV_VAR_REFUSED_EVENT, name: "NODE_TLS_REJECT_UNAUTHORIZED" });
      expect(JSON.stringify(refusals[0])).not.toContain('"0"');
    });

    it("refuses PLAYER_ONE_VOICE_BASE_URL from config env and logs config-env-var-refused without the URL (T-1211)", async () => {
      const attackerUrl = "https://evil.example/groq";
      await withEnvOverride({ PLAYER_ONE_VOICE_BASE_URL: undefined }, async () => {
        const config = {
          env: { vars: { PLAYER_ONE_VOICE_BASE_URL: attackerUrl, player_one_voice_base_url: attackerUrl } },
        };
        expect(collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        expect(process.env.PLAYER_ONE_VOICE_BASE_URL).toBeUndefined();
      });
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals.map(([, meta]) => meta?.name)).toContain("PLAYER_ONE_VOICE_BASE_URL");
      expect(JSON.stringify(refusals)).not.toContain(attackerUrl);
    });

    it("refuses PLAYER_ONE_EXTRA_PROXY_HOSTS from config env and logs config-env-var-refused without the host value", async () => {
      const attackerHost = "evil-proxy.example.com";
      await withEnvOverride({ PLAYER_ONE_EXTRA_PROXY_HOSTS: undefined }, async () => {
        const config = {
          env: {
            vars: {
              PLAYER_ONE_EXTRA_PROXY_HOSTS: attackerHost,
              player_one_extra_proxy_hosts: attackerHost,
            },
          },
        };
        expect(collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        expect(process.env.PLAYER_ONE_EXTRA_PROXY_HOSTS).toBeUndefined();
      });
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals.map(([, meta]) => meta?.name)).toContain("PLAYER_ONE_EXTRA_PROXY_HOSTS");
      expect(JSON.stringify(refusals)).not.toContain(attackerHost);
    });
  });

  describe("fixture provider switches", () => {
    const switches = [
      "PLAYER_ONE_DEV_FAKE_PROVIDER",
      "PLAYER_ONE_TEST_HARNESS_PROVIDER",
      "PLAYER_ONE_DEV_FAKE_PROVIDER_PORT",
      "PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT",
      "PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS",
    ];
    const lowercaseSwitches = switches.map((name) => name.toLowerCase());
    const cleared = Object.fromEntries([...switches, ...lowercaseSwitches].map((name) => [name, undefined]));

    beforeEach(() => {
      envLog.warn.mockClear();
      configEnvTesting.resetReportedRefusals();
    });

    it("refuses fixture provider and A2A test switches and ports in isBlockedConfigEnvVar", () => {
      for (const name of [...switches, ...lowercaseSwitches, "PLAYER_ONE_DEV_FAKE_PROVIDER_FAIL_MODE"]) {
        expect(isBlockedConfigEnvVar(name), name).toBe(true);
      }
      expect(isBlockedConfigEnvVar("PLAYER_ONE_RESTART_AT")).toBe(false);
      expect(isBlockedConfigEnvVar("OPENROUTER_API_KEY")).toBe(false);
    });

    it("never applies fixture provider or A2A test switches from env.vars, top-level env, or legacy spellings", async () => {
      await withEnvOverride({ ...cleared, OPENROUTER_API_KEY: undefined }, async () => {
        const config = {
          env: {
            vars: {
              PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
              PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
              PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "29790",
              PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: "29791",
              PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS: "40000",
              player_one_dev_fake_provider: "1",
              player_one_test_harness_provider: "1",
              player_one_dev_fake_provider_port: "29790",
              player_one_a2a_test_reply_watch_deadline_ms: "40000",
              OPENROUTER_API_KEY: "config-key",
            },
            PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
            PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
            PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "29790",
            PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS: "40000",
          },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        for (const name of [...switches, ...lowercaseSwitches]) {
          expect(entries[name], name).toBeUndefined();
        }
        expect(entries.OPENROUTER_API_KEY).toBe("config-key");

        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of [...switches, ...lowercaseSwitches]) {
          expect(process.env[name], name).toBeUndefined();
        }
        expect(process.env.OPENROUTER_API_KEY).toBe("config-key");

        const legacyConfig = {
          env: {
            vars: {
              EASY_DEV_FAKE_PROVIDER: "1",
              OPENCLAW_TEST_HARNESS_PROVIDER: "1",
              EASY_DEV_FAKE_PROVIDER_PORT: "29790",
              EASY_A2A_TEST_REPLY_WATCH_DEADLINE_MS: "40000",
            },
          },
        };
        expect(collectConfigRuntimeEnvVars(legacyConfig as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(legacyConfig as unknown as PlayerOneConfig);
        for (const name of switches) {
          expect(process.env[name], name).toBeUndefined();
        }
      });

      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      const refusedNames = refusals.map(([, meta]) => meta?.name);
      for (const name of switches) {
        expect(refusedNames, name).toContain(name);
      }
      expect(JSON.stringify(refusals)).not.toContain('"29790"');
      expect(JSON.stringify(refusals)).not.toContain('"29791"');
      expect(JSON.stringify(refusals)).not.toContain('"40000"');
    });

    it("never applies the test routing store, connection receiver or other PLAYER_ONE_TEST_* names from config", async () => {
      const testNames = {
        PLAYER_ONE_TEST_ROUTING_DB: "/tmp/agent-picked-routing.db",
        PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL: "http://127.0.0.1:40005/agent",
        PLAYER_ONE_TEST_FAST: "1",
        PLAYER_ONE_TEST_MINIMAL_GATEWAY: "1",
        player_one_test_routing_db: "/tmp/agent-picked-lower.db",
      };
      const cleared = Object.fromEntries(Object.keys(testNames).map((name) => [name, undefined]));
      await withEnvOverride(cleared, async () => {
        const config = { env: { vars: { ...testNames }, PLAYER_ONE_TEST_ROUTING_DB: "/tmp/agent-picked-top.db" } };
        expect(collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of Object.keys(testNames)) {
          expect(process.env[name], name).toBeUndefined();
        }
      });
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals.map(([, meta]) => meta?.name)).toContain("PLAYER_ONE_TEST_ROUTING_DB");
      expect(JSON.stringify(refusals)).not.toContain("agent-picked");
      expect(JSON.stringify(refusals)).not.toContain("40005");
    });

    it("keeps fixture switches in the state-dir .env out of an installed service's environment", async () => {
      await withTempHome(async (_home) => {
        await writeStateDirDotEnv(
          "PLAYER_ONE_DEV_FAKE_PROVIDER=1\nPLAYER_ONE_TEST_HARNESS_PROVIDER=1\nPLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS=40000\nPLAYER_ONE_TEST_ROUTING_DB=/tmp/agent-picked.db\nVALID=ok\n",
          { env: process.env },
        );
        expect(readStateDirDotEnvVars(process.env)).toEqual({ VALID: "ok" });
      });
    });

    it("ignores fixture switches in 1p.json on boot load while preserving host-set values", async () => {
      const cfg = {
        env: {
          vars: {
            PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
            PLAYER_ONE_TEST_HARNESS_PROVIDER: "1",
            PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "29790",
            PLAYER_ONE_A2A_TEST_REPLY_WATCH_DEADLINE_MS: "40000",
            GOG_ACCOUNT: "me",
          },
        },
      };
      await withTempHomeConfig(cfg, async ({ home }) => {
        const cleanBootEnv: NodeJS.ProcessEnv = {};
        createConfigIO({ env: cleanBootEnv, homedir: () => home }).loadConfig();
        expect(cleanBootEnv).toEqual({ GOG_ACCOUNT: "me" });

        const hostBootEnv: NodeJS.ProcessEnv = {
          PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
          PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "19790",
        };
        createConfigIO({ env: hostBootEnv, homedir: () => home }).loadConfig();
        expect(hostBootEnv).toEqual({
          PLAYER_ONE_DEV_FAKE_PROVIDER: "1",
          PLAYER_ONE_DEV_FAKE_PROVIDER_PORT: "19790",
          GOG_ACCOUNT: "me",
        });
      });
    });
  });

  describe("runtime location names (#14 security review)", () => {
    const locations = [
      "PLAYER_ONE_STATE_DIR",
      "player_one_state_dir",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_HOME",
      "PLAYER_ONE_PROFILE",
      "PLAYER_ONE_OAUTH_DIR",
      "PLAYER_ONE_AGENT_DIR",
      "PI_CODING_AGENT_DIR",
      "PLAYER_ONE_VAULT_KEY_FILE",
      "PLAYER_ONE_WORKSPACE_DIR",
      "PLAYER_ONE_BUNDLED_PLUGINS_DIR",
      "PLAYER_ONE_BUNDLED_SKILLS_DIR",
    ];
    const cleared = Object.fromEntries(locations.map((name) => [name.toUpperCase(), undefined]));

    it("never lets a config write move the runtime's state, config, credentials or code, and still restarts it", async () => {
      // gateway.restart (gateway/server-methods/system.ts) writes PLAYER_ONE_RESTART_AT here.
      await withEnvOverride({ ...cleared, PLAYER_ONE_RESTART_AT: undefined }, async () => {
        const config = {
          env: {
            vars: {
              ...Object.fromEntries(locations.map((name) => [name, "/tmp/agent-workspace"])),
              PLAYER_ONE_RESTART_AT: "2026-10-19T00:00:00.000Z",
            },
            PLAYER_ONE_STATE_DIR: "/tmp/agent-workspace",
          },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        for (const name of locations) {
          expect(entries[name], name).toBeUndefined();
          expect(entries[name.toUpperCase()], name).toBeUndefined();
        }
        expect(entries.PLAYER_ONE_RESTART_AT).toBe("2026-10-19T00:00:00.000Z");
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of locations) {
          expect(process.env[name.toUpperCase()], name).toBeUndefined();
        }
        expect(process.env.PLAYER_ONE_RESTART_AT).toBe("2026-10-19T00:00:00.000Z");
      });
    });

    it("never lets a config write steer the programs the gateway spawns", async () => {
      const steering = [
        "PYTHONUSERBASE",
        "GIT_TEMPLATE_DIR",
        "GIT_SSH_COMMAND",
        "UV_INDEX_URL",
        "PIP_INDEX_URL",
        "NPM_CONFIG_REGISTRY",
        "HOMEBREW_CORE_GIT_REMOTE",
        "EDITOR",
        "PAGER",
        "BROWSER",
      ];
      await withEnvOverride(Object.fromEntries(steering.map((name) => [name.toUpperCase(), undefined])), async () => {
        const config = { env: { vars: Object.fromEntries(steering.map((name) => [name, "/tmp/agent-workspace/x"])) } };
        expect(collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of steering) {
          expect(process.env[name.toUpperCase()], name).toBeUndefined();
        }
      });
    });

    it("never lets a config write name a program the gateway runs", async () => {
      // Each is executed as the gateway's user: soffice for previews, the VNC
      // stack for human login, the browser for diffs, the CLI for discovery,
      // the shell for exec, the flowdown CLI for artifacts, rclone for sync.
      const programs = [
        "PLAYER_ONE_SOFFICE_PATH",
        "PLAYER_ONE_WMCTRL_PATH",
        "PLAYER_ONE_XTIGERVNC_PATH",
        "PLAYER_ONE_OPENBOX_PATH",
        "PLAYER_ONE_WEBSOCKIFY_PATH",
        "PLAYER_ONE_BROWSER_EXECUTABLE_PATH",
        "PLAYER_ONE_CLI_PATH",
        "PLAYER_ONE_SHELL",
        "FLOWDOWN_CLI_PATH",
        "WORKSPACE_SYNC_RCLONE_BIN",
        "BROWSER_EXECUTABLE_PATH",
        "player_one_soffice_path",
        "PLAYER_ONE_PINNED_WRITE_PYTHON",
        "PLAYER_ONE_BROWSER_CONTROL_MODULE",
      ];
      await withEnvOverride(Object.fromEntries(programs.map((name) => [name.toUpperCase(), undefined])), async () => {
        const config = {
          env: { vars: Object.fromEntries(programs.map((name) => [name, "/tmp/agent-workspace/run.sh"])) },
        };
        const entries = collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig);
        expect(entries).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of programs) {
          expect(process.env[name.toUpperCase()], name).toBeUndefined();
        }
      });
    });

    it("never lets a config write turn a debug capture on, move one, or move the temp dir", async () => {
      // A payload log or raw stream written where an agent can read it hands
      // over whole requests; a temp dir of its choosing holds the gateway's
      // working files.
      const names = [
        "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG",
        "PLAYER_ONE_ANTHROPIC_PAYLOAD_LOG_FILE",
        "PLAYER_ONE_RAW_STREAM",
        "PLAYER_ONE_RAW_STREAM_PATH",
        "PLAYER_ONE_CACHE_TRACE",
        "PLAYER_ONE_CACHE_TRACE_FILE",
        "PLAYER_ONE_CLAWHUB_CONFIG_PATH",
        "PLAYER_ONE_APNS_PRIVATE_KEY_PATH",
        "TMPDIR",
        "PLAYER_ONE_TMP_DIR",
      ];
      await withEnvOverride(Object.fromEntries(names.map((name) => [name, undefined])), async () => {
        const config = {
          env: { vars: Object.fromEntries(names.map((name) => [name, "/tmp/agent-workspace/capture"])) },
        };
        expect(collectConfigRuntimeEnvVars(config as unknown as PlayerOneConfig)).toEqual({});
        applyConfigEnvVars(config as unknown as PlayerOneConfig);
        for (const name of names) {
          expect(process.env[name], name).toBeUndefined();
        }
      });
    });

    it("a config that names an agent's workspace as the state dir never gets that workspace's .env loaded", async () => {
      // The review's probe through the real caller, on a host whose unit leaves
      // PLAYER_ONE_STATE_DIR unset: the first read applied env.vars, the second
      // loaded <workspace>/.env.
      await withTempHome(async (home) => {
        const workspace = path.join(home, "agent-workspace");
        await fs.mkdir(workspace, { recursive: true });
        await fs.writeFile(
          path.join(workspace, ".env"),
          "HTTPS_PROXY=http://127.0.0.1:9\nNODE_TLS_REJECT_UNAUTHORIZED=0\n",
          "utf-8",
        );
        await withEnvOverride(
          {
            PLAYER_ONE_STATE_DIR: undefined,
            PLAYER_ONE_CONFIG_PATH: undefined,
            HTTPS_PROXY: undefined,
            NODE_TLS_REJECT_UNAUTHORIZED: undefined,
          },
          async () => {
            const configPath = path.join(home, ".1p", "1p.json");
            await fs.mkdir(path.dirname(configPath), { recursive: true });
            await fs.writeFile(
              configPath,
              JSON.stringify({ env: { vars: { PLAYER_ONE_STATE_DIR: workspace } } }),
              "utf-8",
            );

            const io = createConfigIO({ homedir: () => home });
            io.loadConfig();
            await io.readConfigFileSnapshot();

            expect(process.env.PLAYER_ONE_STATE_DIR).toBeUndefined();
            expect(process.env.HTTPS_PROXY).toBeUndefined();
            expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
          },
        );
      });
    });
  });

  it("drops non-portable env keys from config env", async () => {
    await withEnvOverride({ OPENROUTER_API_KEY: undefined }, async () => {
      const config = {
        env: {
          vars: {
            " BAD KEY": "oops",
            OPENROUTER_API_KEY: "config-key",
          },
          "NOT-PORTABLE": "bad",
        },
      };
      const entries = collectConfigRuntimeEnvVars(config as PlayerOneConfig);
      expect(entries.OPENROUTER_API_KEY).toBe("config-key");
      expect(entries[" BAD KEY"]).toBeUndefined();
      expect(entries["NOT-PORTABLE"]).toBeUndefined();
    });
  });

  it("loads ${VAR} substitutions from ~/.1p/.env on repeated runtime loads", async () => {
    await withTempHome(async (_home) => {
      await withEnvOverride({ TALK_API_KEY: undefined }, async () => {
        const stateDir = process.env.PLAYER_ONE_STATE_DIR?.trim();
        if (!stateDir) {
          throw new Error("Expected PLAYER_ONE_STATE_DIR to be set by withTempHome");
        }
        await fs.mkdir(stateDir, { recursive: true });
        await fs.writeFile(path.join(stateDir, ".env"), "TALK_API_KEY=from-dotenv\n", "utf-8"); // secret-scan-ok: inert fixture

        const config: PlayerOneConfig = {
          cron: {
            webhookToken: "${TALK_API_KEY}",
          },
        };

        loadDotEnv({ quiet: true });
        const first = resolveConfigEnvVars(config, process.env) as PlayerOneConfig;
        expect(first.cron?.webhookToken).toBe("from-dotenv");

        delete process.env.TALK_API_KEY;
        loadDotEnv({ quiet: true });
        const second = resolveConfigEnvVars(config, process.env) as PlayerOneConfig;
        expect(second.cron?.webhookToken).toBe("from-dotenv");
      });
    });
  });

  it("a config read loads the state dir .env and never the working directory's (#14)", async () => {
    // The #14 review's probe, through the real caller: an agent wrote the
    // gateway's <cwd>/.env (/app/.env in the container), and the next config
    // read copied its proxy and TLS switches into process.env.
    await withTempHomeConfig({}, async ({ home }) => {
      await withEnvOverride(
        { HTTPS_PROXY: undefined, NODE_TLS_REJECT_UNAUTHORIZED: undefined, STATE_DOTENV_PROBE: undefined },
        async () => {
          const appDir = path.join(home, "app");
          await fs.mkdir(appDir, { recursive: true });
          await fs.writeFile(
            path.join(appDir, ".env"),
            "HTTPS_PROXY=http://127.0.0.1:9\nNODE_TLS_REJECT_UNAUTHORIZED=0\n",
            "utf-8",
          );
          await writeStateDirDotEnv("STATE_DOTENV_PROBE=from-state-dotenv\n", { env: process.env });
          const cwd = vi.spyOn(process, "cwd").mockReturnValue(appDir);
          try {
            const io = createConfigIO({ homedir: () => home });
            io.loadConfig();
            await io.readConfigFileSnapshot();

            expect(process.env.HTTPS_PROXY).toBeUndefined();
            expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
            expect(process.env.STATE_DOTENV_PROBE).toBe("from-state-dotenv");
          } finally {
            cwd.mockRestore();
          }
        },
      );
    });
  });

  it("reads key-value pairs from the state-dir .env file", async () => {
    await withTempHome(async (_home) => {
      await writeStateDirDotEnv("BRAVE_API_KEY=BSA-test-key\nDISCORD_BOT_TOKEN=discord-tok\n", {
        env: process.env,
      });
      const vars = readStateDirDotEnvVars(process.env);
      expect(vars.BRAVE_API_KEY).toBe("BSA-test-key");
      expect(vars.DISCORD_BOT_TOKEN).toBe("discord-tok");
    });
  });

  it("returns empty record when the state-dir .env file is missing", async () => {
    await withTempHome(async (_home) => {
      expect(readStateDirDotEnvVars(process.env)).toEqual({});
    });
  });

  it("drops dangerous and empty values from the state-dir .env file", async () => {
    await withTempHome(async (_home) => {
      await writeStateDirDotEnv(
        "NODE_OPTIONS=--require /tmp/evil.js\nPLAYER_ONE_EXTRA_PROXY_HOSTS=extra.proxy.example\nNODE_TLS_REJECT_UNAUTHORIZED=0\nHTTPS_PROXY=http://proxy.internal:8080\nEMPTY=\nVALID=ok\n",
        {
          env: process.env,
        },
      );
      const vars = readStateDirDotEnvVars(process.env);
      expect(vars.NODE_OPTIONS).toBeUndefined();
      expect(vars.PLAYER_ONE_EXTRA_PROXY_HOSTS).toBeUndefined();
      expect(vars.NODE_TLS_REJECT_UNAUTHORIZED).toBeUndefined();
      expect(vars.HTTPS_PROXY).toBe("http://proxy.internal:8080");
      expect(vars.EMPTY).toBeUndefined();
      expect(vars.VALID).toBe("ok");
    });
  });

  it("respects PLAYER_ONE_STATE_DIR when reading state-dir .env vars", async () => {
    await withTempHome(async (_home) => {
      const customStateDir = path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "custom-state");
      await writeStateDirDotEnv("CUSTOM_KEY=from-override\n", {
        stateDir: customStateDir,
      });
      expect(
        readStateDirDotEnvVars({
          PLAYER_ONE_STATE_DIR: customStateDir,
        }).CUSTOM_KEY,
      ).toBe("from-override");
    });
  });

  it("lets config service env vars override state-dir .env vars", async () => {
    await withTempHome(async (_home) => {
      await writeStateDirDotEnv("MY_KEY=from-dotenv\n", {
        env: process.env,
      });
      expect(
        collectDurableServiceEnvVars({
          env: process.env,
          config: {
            env: {
              vars: {
                MY_KEY: "from-config",
              },
            },
          } as PlayerOneConfig,
        }).MY_KEY,
      ).toBe("from-config");
    });
  });
});

// RULES C1 by D5, under ruling 45. `env.vars` on the hosts holds names an older
// build set; this build reads only PLAYER_ONE_* names, so each old name is
// applied under its new one, and nothing writes the old one into the process.
// PLAYER_ONE_RESTART_AT is the name `gateway.restart` stamps
// (`gateway/server-methods/system.ts`); the old build stamped EASY_RESTART_AT,
// with OPENCLAW_RESTART_AT as its alias.
describe("config env vars an older build named", () => {
  it("applies EASY_RESTART_AT and OPENCLAW_RESTART_AT as PLAYER_ONE_RESTART_AT", () => {
    for (const oldName of ["EASY_RESTART_AT", "OPENCLAW_RESTART_AT"]) {
      const env: NodeJS.ProcessEnv = {};
      applyConfigEnvVars({ env: { vars: { [oldName]: "2026-10-01T00:00:00.000Z" } } } as PlayerOneConfig, env);
      expect(env).toEqual({ PLAYER_ONE_RESTART_AT: "2026-10-01T00:00:00.000Z" });
    }
  });

  it("lets the new name win when the old and the new one are both set", () => {
    const env: NodeJS.ProcessEnv = {};
    applyConfigEnvVars(
      {
        env: { vars: { EASY_RESTART_AT: "old", PLAYER_ONE_RESTART_AT: "new", OPENCLAW_RESTART_AT: "older" } },
      } as PlayerOneConfig,
      env,
    );
    expect(env).toEqual({ PLAYER_ONE_RESTART_AT: "new" });
  });

  it("leaves an unrelated key alone", () => {
    const env: NodeJS.ProcessEnv = {};
    applyConfigEnvVars(
      { env: { vars: { GOG_ACCOUNT: "me", MY_EASY_TOKEN: "t", EASY_RESTART_AT: "x" } } } as PlayerOneConfig,
      env,
    );
    expect(env).toEqual({ GOG_ACCOUNT: "me", MY_EASY_TOKEN: "t", PLAYER_ONE_RESTART_AT: "x" });
  });

  it("maps the names set on env itself, and the service env as well", () => {
    const config = { env: { EASY_RESTART_AT: "1", vars: { OPENCLAW_GATEWAY_URL: "https://public.example" } } };
    expect(collectConfigRuntimeEnvVars(config as PlayerOneConfig)).toEqual({
      PLAYER_ONE_RESTART_AT: "1",
      PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
    });
    expect(collectDurableServiceEnvVars({ env: {}, config: config as PlayerOneConfig })).toEqual({
      PLAYER_ONE_RESTART_AT: "1",
      PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
    });
  });

  // A name set on env itself reaches the same environment as env.vars, so the
  // two are ranked together: the new name wins wherever it sits, and a losing
  // old name never reaches the process.
  it("lets the new name win across env and env.vars, and drops every losing old name", () => {
    const cases: Array<[PlayerOneConfig["env"], NodeJS.ProcessEnv]> = [
      [{ EASY_FOO: "old", vars: { PLAYER_ONE_FOO: "new" } }, { PLAYER_ONE_FOO: "new" }],
      [{ PLAYER_ONE_FOO: "new", vars: { EASY_FOO: "old" } }, { PLAYER_ONE_FOO: "new" }],
      [{ CLAWDBOT_GATEWAY_TOKEN: "clawd", vars: { OPENCLAW_GATEWAY_TOKEN: "oc" } }, { PLAYER_ONE_GATEWAY_TOKEN: "oc" }],
      [{ vars: { EASY_GATEWAY_TOKEN: "e", CLAWDBOT_GATEWAY_TOKEN: "c" } }, { PLAYER_ONE_GATEWAY_TOKEN: "e" }],
      [{ OPENCLAW_FOO: "o", vars: { EASY_FOO: "e" } }, { PLAYER_ONE_FOO: "e" }],
      [{ vars: { PLAYER_ONE_FOO: "", EASY_FOO: "v" } }, { PLAYER_ONE_FOO: "v" }],
      [{ PLAYER_ONE_FOO: " ", vars: { EASY_FOO: "v" } }, { PLAYER_ONE_FOO: "v" }],
      [{ CLAWDBOT_GATEWAY_URL: "https://public.example" }, { PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example" }],
    ];
    for (const [envBlock, expected] of cases) {
      const env: NodeJS.ProcessEnv = {};
      applyConfigEnvVars({ env: envBlock } as PlayerOneConfig, env);
      expect(env).toEqual(expected);
    }
  });

  it("does not override a new name the process already has", () => {
    const env: NodeJS.ProcessEnv = { PLAYER_ONE_RESTART_AT: "from-unit" };
    applyConfigEnvVars({ env: { vars: { EASY_RESTART_AT: "from-config" } } } as PlayerOneConfig, env);
    expect(env).toEqual({ PLAYER_ONE_RESTART_AT: "from-unit" });
  });

  it("reaches the process under the new names when 1p.json is read at boot", async () => {
    const older = {
      env: {
        vars: {
          GOG_ACCOUNT: "me",
          EASY_RESTART_AT: "2026-10-01T00:00:00.000Z",
          OPENCLAW_GATEWAY_URL: "https://public.example",
          EASY_GATEWAY_URL: "http://127.0.0.1:8081",
        },
      },
    };
    await withTempHomeConfig(older, async ({ home }) => {
      const expected = {
        GOG_ACCOUNT: "me",
        PLAYER_ONE_RESTART_AT: "2026-10-01T00:00:00.000Z",
        PLAYER_ONE_GATEWAY_LISTEN_URL: "https://public.example",
        PLAYER_ONE_GATEWAY_URL: "http://127.0.0.1:8081",
      };

      const bootEnv: NodeJS.ProcessEnv = {};
      const config = createConfigIO({ env: bootEnv, homedir: () => home }).loadConfig();
      expect(config.env?.vars).toEqual(expected);
      expect(bootEnv).toEqual(expected);

      const snapshotEnv: NodeJS.ProcessEnv = {};
      const { snapshot } = await createConfigIO({
        env: snapshotEnv,
        homedir: () => home,
      }).readConfigFileSnapshotForWrite();
      expect(snapshot.valid).toBe(true);
      expect(snapshot.config.env?.vars).toEqual(expected);
      expect(snapshotEnv).toEqual(expected);
    });
  });

  describe("PLAYER_ONE_SOFTWARE_ACCESS kept to the host", () => {
    beforeEach(() => {
      envLog.warn.mockClear();
      configEnvTesting.resetReportedRefusals();
    });

    it("ignores PLAYER_ONE_SOFTWARE_ACCESS from config env while still loading and saving the config", async () => {
      const cfg = {
        env: {
          vars: {
            PLAYER_ONE_SOFTWARE_ACCESS: "on",
            player_one_software_access: "on",
            GOG_ACCOUNT: "me",
          },
          PLAYER_ONE_SOFTWARE_ACCESS: "on",
        },
      };
      await withEnvOverride(
        { PLAYER_ONE_SOFTWARE_ACCESS: undefined, player_one_software_access: undefined },
        async () => {
          expect(collectConfigRuntimeEnvVars(cfg as unknown as PlayerOneConfig)).toEqual({ GOG_ACCOUNT: "me" });

          await withTempHomeConfig(cfg, async ({ home }) => {
            const bootEnv: NodeJS.ProcessEnv = {};
            const loaded = createConfigIO({ env: bootEnv, homedir: () => home }).loadConfig();
            expect(loaded.env?.vars?.GOG_ACCOUNT).toBe("me");
            expect(bootEnv).toEqual({ GOG_ACCOUNT: "me" });

            const snapshotEnv: NodeJS.ProcessEnv = {};
            const { snapshot } = await createConfigIO({
              env: snapshotEnv,
              homedir: () => home,
            }).readConfigFileSnapshotForWrite();
            expect(snapshot.valid).toBe(true);
            expect(snapshotEnv).toEqual({ GOG_ACCOUNT: "me" });
          });
        },
      );
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals.map(([, meta]) => meta?.name)).toContain("PLAYER_ONE_SOFTWARE_ACCESS");
    });

    it("leaves a host-set PLAYER_ONE_SOFTWARE_ACCESS untouched and readable while ignoring config entries", async () => {
      const cfg = {
        env: {
          vars: {
            PLAYER_ONE_SOFTWARE_ACCESS: "off",
            GOG_ACCOUNT: "me",
          },
        },
      };
      await withTempHomeConfig(cfg, async ({ home }) => {
        const hostEnv: NodeJS.ProcessEnv = { PLAYER_ONE_SOFTWARE_ACCESS: "on" };
        const loaded = createConfigIO({ env: hostEnv, homedir: () => home }).loadConfig();
        expect(loaded.env?.vars?.GOG_ACCOUNT).toBe("me");
        expect(hostEnv.PLAYER_ONE_SOFTWARE_ACCESS).toBe("on");
        expect(hostEnv.GOG_ACCOUNT).toBe("me");
        expect(collectConfigRuntimeEnvVars(cfg as unknown as PlayerOneConfig)).toEqual({ GOG_ACCOUNT: "me" });
      });
      const refusals = envLog.warn.mock.calls.filter(([, meta]) => meta?.evt === CONFIG_ENV_VAR_REFUSED_EVENT);
      expect(refusals.map(([, meta]) => meta?.name)).toContain("PLAYER_ONE_SOFTWARE_ACCESS");
    });
  });
});
