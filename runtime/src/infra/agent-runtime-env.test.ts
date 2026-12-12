import { describe, expect, it } from "vitest";
import { buildAgentRuntimeBaseEnv } from "./agent-runtime-env.js";

describe("agent runtime environment", () => {
  it("starts Linux children from an allowlist instead of the gateway environment", () => {
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/local/bin:/usr/bin",
        HOME: "/home/gateway",
        USER: "gateway",
        LOGNAME: "gateway",
        SHELL: "/bin/bash",
        LANG: "en_US.UTF-8",
        LC_TIME: "en_GB.UTF-8",
        TERM: "xterm-256color",
        OPENAI_API_KEY: "not-for-children",
        PLAYER_ONE_GATEWAY_TOKEN: "not-for-children",
        HTTPS_PROXY: "http://name:password@proxy.invalid",
        SSH_AUTH_SOCK: "/run/user/1000/agent.sock",
        DEPLOYMENT_SECRET: "not-for-children",
      },
    });

    expect(env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/gateway",
      USER: "gateway",
      LOGNAME: "gateway",
      SHELL: "/bin/bash",
      LANG: "en_US.UTF-8",
      LC_TIME: "en_GB.UTF-8",
      TERM: "xterm-256color",
    });
  });

  it("forwards state and workspace directory overrides to children", () => {
    // A child that inherits HOME but not PLAYER_ONE_STATE_DIR resolves the default
    // ~/.player-one. In a managed container that is the wrong disk, and a CLI run there
    // will initialise a second, empty state tree beside the real one. These are paths,
    // not credentials, so they must survive the scrub.
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/home/node",
        PLAYER_ONE_STATE_DIR: "/data/state",
        PLAYER_ONE_WORKSPACE_DIR: "/data/workspaces",
        PLAYER_ONE_GATEWAY_TOKEN: "not-for-children", // secret-scan-ok: fixture asserting the token is withheld
        PLAYER_ONE_PUBLIC_URL: "https://tenant.example",
      },
    });

    expect(env.PLAYER_ONE_STATE_DIR).toBe("/data/state");
    expect(env.PLAYER_ONE_WORKSPACE_DIR).toBe("/data/workspaces");
    // Widening the allowlist must not become a general PLAYER_ONE_* passthrough.
    expect(env.PLAYER_ONE_GATEWAY_TOKEN).toBeUndefined();
    expect(env.PLAYER_ONE_PUBLIC_URL).toBeUndefined();
  });

  it("keeps persistent tool locations without inheriting package-manager credentials", () => {
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "linux",
      sourceEnv: {
        PLAYER_ONE_TOOLS: "/data/state/tools",
        NPM_CONFIG_PREFIX: "/data/state/tools/npm",
        // The shared caches (#396): without these each agent user rebuilds a
        // private ~/.npm and ~/.cache/pip in an unmeasurable home.
        NPM_CONFIG_CACHE: "/data/state/tools/npm-cache",
        PIP_CACHE_DIR: "/data/state/tools/pip-cache",
        PIPX_HOME: "/data/state/tools/pipx",
        CARGO_HOME: "/data/state/tools/cargo",
        UV_PYTHON_INSTALL_DIR: "/data/state/tools/uv/python",
        YARN_GLOBAL_FOLDER: "/data/state/tools/yarn",
        NPM_TOKEN: "not-for-children",
        CARGO_REGISTRIES_CRATES_IO_TOKEN: "not-for-children",
      },
    });

    expect(env).toEqual({
      PLAYER_ONE_TOOLS: "/data/state/tools",
      NPM_CONFIG_PREFIX: "/data/state/tools/npm",
      NPM_CONFIG_CACHE: "/data/state/tools/npm-cache",
      PIP_CACHE_DIR: "/data/state/tools/pip-cache",
      PIPX_HOME: "/data/state/tools/pipx",
      CARGO_HOME: "/data/state/tools/cargo",
      UV_PYTHON_INSTALL_DIR: "/data/state/tools/uv/python",
      YARN_GLOBAL_FOLDER: "/data/state/tools/yarn",
    });
  });

  it("passes telemetry opt-outs through without leaking other vendor variables", () => {
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "linux",
      sourceEnv: {
        DO_NOT_TRACK: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        HOMEBREW_NO_ANALYTICS: "1",
        ANTHROPIC_API_KEY: "not-for-children", // secret-scan-ok
      },
    });

    expect(env).toEqual({
      DO_NOT_TRACK: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      HOMEBREW_NO_ANALYTICS: "1",
    });
  });

  it("passes user session bus variables through under vault-native without widening credential or agent sockets", () => {
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        HOME: "/home/gateway",
        XDG_RUNTIME_DIR: "/run/user/1000",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
        SSH_AUTH_SOCK: "/run/user/1000/agent.sock",
        HTTPS_PROXY: "http://proxy.invalid:8080",
        OPENAI_API_KEY: "not-for-children", // secret-scan-ok
        PLAYER_ONE_GATEWAY_TOKEN: "not-for-children", // secret-scan-ok
      },
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/gateway",
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
  });

  it("keeps Windows development variables without claiming isolation", () => {
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "vault-native",
      platform: "win32",
      sourceEnv: {
        Path: "C:\\Windows\\System32",
        SystemRoot: "C:\\Windows",
        COMSPEC: "C:\\Windows\\System32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        USERPROFILE: "C:\\Users\\developer",
        TEMP: "C:\\Temp",
        PSModulePath: "C:\\Modules",
        OPENAI_API_KEY: "not-for-children",
      },
    });

    expect(env).toMatchObject({
      Path: "C:\\Windows\\System32",
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      USERPROFILE: "C:\\Users\\developer",
      TEMP: "C:\\Temp",
      PSModulePath: "C:\\Modules",
    });
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
  });

  it("withholds every credential-shaped name on the legacy profile too, and keeps the rest of the environment", () => {
    // Until local-ai #7 the legacy profile passed an operator's own provider
    // keys to children; the operator ended that on 2026-10-11.
    const env = buildAgentRuntimeBaseEnv({
      installationProfile: "legacy-compatible",
      platform: "linux",
      sourceEnv: {
        PATH: "/usr/bin",
        GOG_KEYRING_PASSWORD: "legacy-job-password", // secret-scan-ok
        OPENAI_API_KEY: "legacy-provider-key", // secret-scan-ok
        GROQ_API_KEY: "managed-infrastructure-key", // secret-scan-ok
        // Fold's embedding key, left in the shared tenant secret the gateway imports.
        GOOGLE_API_KEY: "platform-embedding-key", // secret-scan-ok
        CUSTOMER_SETTING: "kept",
        PLAYER_ONE_GATEWAY_TOKEN: "never-projected", // secret-scan-ok
        PLAYER_ONE_ADMIN_INSTANCE_TOKEN: "never-projected", // secret-scan-ok
        PLAYER_ONE_VAULT_KEY: "never-projected", // secret-scan-ok
        PLAYER_ONE_VAULT_CAPABILITY: "never-projected", // secret-scan-ok
        // The platform's key for a model provider it runs itself: it reached a
        // transcript through `env` on a legacy-profile tenant (local-ai #7).
        LLM_PROVIDER_PLAYER_ONE_API_KEY: "never-projected", // secret-scan-ok
      },
    });

    expect(env).toEqual({
      PATH: "/usr/bin",
      CUSTOMER_SETTING: "kept",
    });
  });
});
