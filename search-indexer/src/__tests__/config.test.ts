import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.js";

function requiredEnvironment(stateDir: string): NodeJS.ProcessEnv {
  return {
    SEARCH_INDEXER_DB_PATH: path.join(stateDir, "search-indexer.db"),
    SEARCH_INDEXER_OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    SEARCH_INDEXER_OPENCLAW_STATE_DIR: stateDir,
    SEARCH_INDEXER_PLUGIN_DB_PATH: path.join(stateDir, "orchestration.db"),
    SEARCH_INDEXER_WORKSPACE_BASE_PATH: path.join(stateDir, "workspaces"),
  };
}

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
