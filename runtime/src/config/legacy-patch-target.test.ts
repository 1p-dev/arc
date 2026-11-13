// A write to an entry the config file still holds under an old name changes
// that entry whole, under the name the file holds it by, never a half copy
// under the new name (legacy-patch-target.ts). On mai the fake provider's block
// lost its `baseUrl` that way on every boot from 2026-11-03.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetFileLockStateForTest } from "../plugin-sdk/file-lock.js";
import * as io from "./io.js";
import { aimPatchAtLegacyKeys } from "./legacy-patch-target.js";
import { mutateConfigFile } from "./mutate.js";

let dir: string;
const savedEnv: Record<string, string | undefined> = {};

const configPath = () => path.join(dir, "1p.json");
type Written = {
  models: { providers: Record<string, Record<string, unknown> | undefined> };
  browser: { profiles: Record<string, unknown> };
};
const onDisk = () => JSON.parse(fs.readFileSync(configPath(), "utf-8")) as Written;

function resetConfigRuntime(): void {
  io.setRuntimeConfigSnapshotRefreshHandler(null);
  io.clearRuntimeConfigSnapshot();
  io.clearConfigCache();
  io.clearConfigSnapshotCache();
}

/** Entries as a build before the rename wrote them, a header value held in an env reference. */
const OLDER = {
  models: {
    providers: {
      "easy-dev-fake": {
        baseUrl: "http://127.0.0.1:19790/v1",
        api: "openai-completions",
        headers: { "x-fake-tenant": "${FAKE_PROVIDER_KEY}" },
        models: [{ id: "echo-16k", name: "echo-16k" }],
      },
    },
  },
  browser: { profiles: { openclaw: { cdpPort: 18800, color: "#FF4500" } } },
};

beforeEach(() => {
  resetConfigRuntime();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "config-legacy-patch-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "FAKE_PROVIDER_KEY"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = dir;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  process.env.FAKE_PROVIDER_KEY = "fake-key-value"; // secret-scan-ok: inert test value
  fs.writeFileSync(configPath(), `${JSON.stringify(OLDER, null, 2)}\n`, "utf-8");
});

afterEach(async () => {
  await resetFileLockStateForTest();
  resetConfigRuntime();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a write to an entry the file holds under an old name", () => {
  it("changes it whole from a mutator that sets the new name (the fake provider's boot)", async () => {
    await mutateConfigFile((config) => {
      config.models.providers["player-one-dev-fake"] = {
        baseUrl: "http://127.0.0.1:19790/v1",
        api: "openai-completions",
        headers: { "x-fake-tenant": "${FAKE_PROVIDER_KEY}" },
        models: [{ id: "echo-32k", name: "echo-32k" }],
      };
      return true;
    });
    const providers = onDisk().models.providers;
    expect(Object.keys(providers)).toEqual(["easy-dev-fake"]);
    expect(providers["easy-dev-fake"]).toMatchObject({
      baseUrl: "http://127.0.0.1:19790/v1",
      headers: { "x-fake-tenant": "${FAKE_PROVIDER_KEY}" },
      models: [{ id: "echo-32k" }],
    });
  });

  it("changes it whole from a write that starts from the validated snapshot, the env reference kept", async () => {
    const { snapshot, writeOptions } = await io.readConfigFileSnapshotForWrite();
    const config = structuredClone(snapshot.config);
    const profile = config.browser?.profiles?.["player-one"];
    const provider = config.models?.providers?.["player-one-dev-fake"];
    if (!profile || !provider) {
      throw new Error("the snapshot should read both entries under their new names");
    }
    profile.color = "#00AA00";
    provider.models = [{ id: "echo-64k", name: "echo-64k" }] as never;
    await io.writeConfigFile(config, writeOptions);
    const written = onDisk();
    expect(written.browser.profiles).toEqual({ openclaw: { cdpPort: 18800, color: "#00AA00" } });
    expect(written.models.providers["easy-dev-fake"]).toMatchObject({
      baseUrl: "http://127.0.0.1:19790/v1",
      headers: { "x-fake-tenant": "${FAKE_PROVIDER_KEY}" },
      models: [{ id: "echo-64k" }],
    });
    expect(written.models.providers["player-one-dev-fake"]).toBeUndefined();
    expect(fs.readFileSync(configPath(), "utf-8")).not.toContain("fake-key-value");
  });

  it("deletes the old entry when the new name is deleted", () => {
    const base = { models: { providers: { "easy-dev-fake": { baseUrl: "x" }, openai: { baseUrl: "y" } } } };
    expect(aimPatchAtLegacyKeys(base, { models: { providers: { "player-one-dev-fake": null } } })).toEqual({
      models: { providers: { "easy-dev-fake": null } },
    });
  });

  it("leaves a patch alone where the file already holds the new name, or nothing renameable", () => {
    const base = {
      models: { providers: { "player-one-dev-fake": { baseUrl: "x" }, "easy-dev-fake": { baseUrl: "z" } } },
    };
    const patch = { models: { providers: { "player-one-dev-fake": { baseUrl: "y" }, mine: { baseUrl: "w" } } } };
    expect(aimPatchAtLegacyKeys(base, patch)).toBe(patch);
  });
});
