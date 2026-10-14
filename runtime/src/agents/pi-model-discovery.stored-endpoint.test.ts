import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveModel } from "./pi-embedded-runner/model.js";
import { AuthProfilesCredentialStore, discoverModels } from "./pi-model-discovery.js";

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

let agentDir: string;
const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

beforeEach(() => {
  agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "stored-endpoint-"));
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    process.env[key] = "fixture-key-never-sent";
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

async function dispatchHost(provider: string, cfg: PlayerOneConfig | undefined): Promise<string | undefined> {
  const modelRegistry = await discoverModels(new AuthProfilesCredentialStore({}), agentDir);
  const { id } = realCatalogue.recommended(provider);
  const { model, error } = resolveModel(provider, id, agentDir, cfg, { modelRegistry });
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

  it("is Kimi Code's China service for a key with no stored connection (an env-only key keeps today's host)", async () => {
    expect(await dispatchHost("kimi", undefined)).toBe("https://api.kimi.com/coding/");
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
