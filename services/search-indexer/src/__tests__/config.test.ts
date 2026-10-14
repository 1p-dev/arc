import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";

function requiredEnvironment(stateDir: string): NodeJS.ProcessEnv {
  return {
    SEARCH_INDEXER_DB_PATH: path.join(stateDir, "search-indexer.db"),
    SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH: path.join(stateDir, "1p.json"),
    SEARCH_INDEXER_PLAYER_ONE_STATE_DIR: stateDir,
    SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: path.join(stateDir, "config-home"),
    SEARCH_INDEXER_PLUGIN_DB_PATH: path.join(stateDir, "orchestration.db"),
    SEARCH_INDEXER_WORKSPACE_BASE_PATH: path.join(stateDir, "workspaces"),
    SEARCH_INDEXER_HOME_DIR: path.join(stateDir, "home"),
  };
}

/** Every path the launcher must supply, and the whole of that list. */
const REQUIRED_PATH_VARIABLES = [
  "SEARCH_INDEXER_DB_PATH",
  "SEARCH_INDEXER_PLAYER_ONE_CONFIG_PATH",
  "SEARCH_INDEXER_PLAYER_ONE_STATE_DIR",
  "SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME",
  "SEARCH_INDEXER_PLUGIN_DB_PATH",
  "SEARCH_INDEXER_WORKSPACE_BASE_PATH",
  "SEARCH_INDEXER_HOME_DIR",
] as const;

describe("search indexer gateway configuration", () => {
  it("defaults to the colocated gateway and its state-directory credential", () => {
    const stateDir = path.join(process.cwd(), "test-state");
    const config = loadConfig(requiredEnvironment(stateDir));

    expect(config.gatewayUrl).toBe("http://127.0.0.1:18789");
    expect(config.gatewayApiKeyFile).toBe(
      path.join(stateDir, "service-credentials", "search-indexer-history-read.token"),
    );
  });

  it("keeps explicit gateway configuration overrides", () => {
    const stateDir = path.join(process.cwd(), "test-state");
    const keyFile = path.join(process.cwd(), "custom", "history-read.token");
    const config = loadConfig({
      ...requiredEnvironment(stateDir),
      SEARCH_INDEXER_GATEWAY_URL: "http://gateway:18789",
      SEARCH_INDEXER_GATEWAY_API_KEY_FILE: keyFile,
    });

    expect(config.gatewayUrl).toBe("http://gateway:18789");
    expect(config.gatewayApiKeyFile).toBe(keyFile);
  });

  it("defaults the full-sweep retry delay to five minutes, tunable and disableable", () => {
    const stateDir = path.join(process.cwd(), "test-state");
    expect(loadConfig(requiredEnvironment(stateDir)).fullSweepRetryDelayMs).toBe(5 * 60 * 1000);
    expect(
      loadConfig({
        ...requiredEnvironment(stateDir),
        SEARCH_INDEXER_FULL_SWEEP_RETRY_DELAY_MS: "0",
      }).fullSweepRetryDelayMs,
    ).toBe(0);
  });
});

describe("the paths this service is told", () => {
  const stateDir = path.join(process.cwd(), "test-state");

  it.each(REQUIRED_PATH_VARIABLES)("refuses to start without %s, naming it", (name) => {
    // A missing root is the failure mode to fear here, because it does not
    // throw downstream: a directory that is not on disk reads as "nothing to
    // index", which is #751 wearing a different hat. The operator has to be
    // told which variable the launcher forgot, at boot, by name.
    const env = { ...requiredEnvironment(stateDir) };
    delete env[name];
    expect(() => loadConfig(env)).toThrow(new RegExp(name));
  });

  it("refuses a variable that is present but blank", () => {
    // `path.resolve("")` is the working directory, so a blank value used to
    // pass a non-empty check and name whatever directory the container started
    // in. That is a guess, and it is the one this service must never make.
    expect(() =>
      loadConfig({ ...requiredEnvironment(stateDir), SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: "   " }),
    ).toThrow(/SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME/);
  });

  it("takes the config home the launcher gives it, verbatim", () => {
    const configHome = path.join(stateDir, "somewhere", "else");
    const config = loadConfig({
      ...requiredEnvironment(stateDir),
      SEARCH_INDEXER_PLAYER_ONE_CONFIG_HOME: ` ${configHome} `,
    });

    expect(config.playerOneConfigHome).toBe(configHome);
    // The inversion: it is never derived from the state dir, which is a
    // different directory on every container deploy.
    expect(config.playerOneConfigHome).not.toBe(config.playerOneStateDir);
  });

  it("takes the runtime's home the same way, rather than this process's own", () => {
    const homeDir = path.join(stateDir, "runtime-home");
    expect(loadConfig({ ...requiredEnvironment(stateDir), SEARCH_INDEXER_HOME_DIR: homeDir }).homeDir).toBe(
      homeDir,
    );
  });
});
