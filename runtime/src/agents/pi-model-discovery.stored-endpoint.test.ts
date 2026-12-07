// The auth single-store auto-detects ON from the dev box's real
// ~/.1p auth-profiles.json, so a test using a temp agentDir silently
// reads and writes the canonical HOME store: seeded profiles never resolve and
// the real store accumulates leaks. The decision is memoised per process, so
// this must run before the first path resolution -- module scope, above the
// imports.
process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import kimiCodingPlugin from "../../extensions/kimi-coding/index.js";
import modelstudioPlugin from "../../extensions/modelstudio/index.js";
import playerOneModelsPlugin from "../../extensions/player-one-models/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveModel } from "./pi-embedded-runner/model.js";
import { AuthProfilesCredentialStore, discoverModels } from "./pi-model-discovery.js";

// Bundled plugins through vitest's own import, not the plugin loader: the loader
// would jiti-transpile the runtime's source graph behind each one on one core,
// which took the first test here to 110-128 s on a busy runner (T-1207;
// test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([kimiCodingPlugin, modelstudioPlugin, playerOneModelsPlugin]);

/**
 * A curated provider's connection can name a region: Model Studio's Coding
 * Plan has an International and a China host, and Kimi Code an Overseas and a
 * China service, and a key works only on the host of its own region. The
 * catalogue's registration fixes one host per provider, so a turn must go to
 * the host the operator's connection stored (the providers store's baseUrl,
 * which reaches `cfg.models.providers` through the overlay), never to the one
 * the registration fixed. The keys here are fake and never sent.
 */

const ENV_KEYS = ["KIMI_API_KEY", "MODELSTUDIO_API_KEY"] as const;
const FIXTURE_KEY = "fixture-key-never-sent"; // secret-scan-ok: inert fixture

let agentDir: string;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "stored-endpoint-"));
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    process.env[key] = FIXTURE_KEY;
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = saved[key];
    }
  }
  fs.rmSync(agentDir, { recursive: true, force: true });
});

/** A connection as the providers store overlays it: a base URL, an api and no model rows. */
function storedConnection(provider: string, baseUrl: string, api: string): PlayerOneConfig {
  return { models: { providers: { [provider]: { baseUrl, api, models: [] } } } } as unknown as PlayerOneConfig;
}

async function resolveRecommended(provider: string, cfg: PlayerOneConfig | undefined) {
  const modelRegistry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
  const { id } = realCatalogue.recommended(provider);
  return { id, ...resolveModel(provider, id, agentDir, cfg, { modelRegistry }) };
}

async function dispatchHost(provider: string, cfg: PlayerOneConfig | undefined): Promise<string | undefined> {
  const { id, model, error } = await resolveRecommended(provider, cfg);
  expect(error, `${provider}/${id}`).toBeUndefined();
  return model?.baseUrl;
}

describe("the host a curated provider's turn is sent to", () => {
  it("is the Kimi Code service the connection stored, overseas or China", async () => {
    expect(
      await dispatchHost("kimi", storedConnection("kimi", "https://api.kimi.ai/coding/", "anthropic-messages")),
    ).toBe("https://api.kimi.ai/coding/");
    expect(
      await dispatchHost("kimi", storedConnection("kimi", "https://api.kimi.com/coding/", "anthropic-messages")),
    ).toBe("https://api.kimi.com/coding/");
  });

  it("is Kimi Code's China service for a stored key with no stored endpoint", async () => {
    saveAuthProfileStore(
      { version: 1, profiles: { "kimi:default": { type: "api_key", provider: "kimi", key: FIXTURE_KEY } } },
      agentDir,
    );
    expect(await dispatchHost("kimi", undefined)).toBe("https://api.kimi.com/coding/");
  });

  it("is none for an env-only key: a key in the environment is no connection", async () => {
    const { error } = await resolveRecommended("kimi", undefined);
    expect(error).toMatch(/Unknown model/);
  });

  it("is the Model Studio region the connection stored", async () => {
    expect(
      await dispatchHost(
        "modelstudio",
        storedConnection("modelstudio", "https://coding.dashscope.aliyuncs.com/v1", "openai-completions"),
      ),
    ).toBe("https://coding.dashscope.aliyuncs.com/v1");
  });
});
