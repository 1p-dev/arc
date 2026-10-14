import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthProfilesCredentialStore, discoverModels, type DiscoveredModelRegistry } from "./pi-model-discovery.js";

const DEFER_BOOTSTRAP_ENV = "PLAYER_ONE_PI_DEFER_MODEL_RUNTIME_BOOTSTRAP";

describe("discoverModels deferred Pi bootstrap", () => {
  let agentDir: string | undefined;
  let previousFlag: string | undefined;

  afterEach(() => {
    if (previousFlag === undefined) {
      delete process.env[DEFER_BOOTSTRAP_ENV];
    } else {
      process.env[DEFER_BOOTSTRAP_ENV] = previousFlag;
    }
    if (agentDir) {
      fs.rmSync(agentDir, { recursive: true, force: true });
    }
    agentDir = undefined;
    previousFlag = undefined;
  });

  it("returns only after one final refresh makes the registry ready", async () => {
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deferred-bootstrap-"));
    previousFlag = process.env[DEFER_BOOTSTRAP_ENV];
    process.env[DEFER_BOOTSTRAP_ENV] = "1";
    const credentials = new AuthProfilesCredentialStore({});
    const listCredentials = vi.spyOn(credentials, "list"); // secret-scan-ok: mock method

    const registry: DiscoveredModelRegistry = await discoverModels(credentials, agentDir);

    expect(listCredentials).toHaveBeenCalledTimes(1);
    expect(registry.find("anthropic", "claude-opus-5-5")).toBeTruthy();
    expect(() => registry.modelRuntime.getModels()).not.toThrow();
  });
});
