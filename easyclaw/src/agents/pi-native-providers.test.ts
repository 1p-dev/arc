import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { discoverAuthStorage, discoverModels } from "./pi-model-discovery.js";
import { PI_OAUTH_PROVIDER_IDS, loadPiNativeRuntimeProviders } from "./pi-native-providers.js";

describe("Easy Pi native provider set", () => {
  let agentDir: string | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (agentDir) {
      fs.rmSync(agentDir, { recursive: true, force: true });
      agentDir = undefined;
    }
  });

  it("loads the exact fixed runtime providers in dispatch order without model rows", async () => {
    const pending = loadPiNativeRuntimeProviders();
    expect(loadPiNativeRuntimeProviders()).toBe(pending);
    const providers = await pending;

    expect(providers.map((provider) => provider.id)).toEqual([
      "anthropic",
      "openai",
      "openai-codex",
      "xai",
      "google",
    ]);
    expect(providers.map((provider) => provider.getModels())).toEqual([[], [], [], [], []]);
    expect(
      providers.map((provider) => ({
        id: provider.id,
        apiKey: Boolean(provider.auth.apiKey), // secret-scan-ok: boolean test projection
        oauth: Boolean(provider.auth.oauth),
      })),
    ).toEqual([
      { id: "anthropic", apiKey: true, oauth: true },
      { id: "openai", apiKey: true, oauth: false },
      { id: "openai-codex", apiKey: false, oauth: true },
      { id: "xai", apiKey: true, oauth: true },
      { id: "google", apiKey: true, oauth: false },
    ]);
    expect(providers.every((provider) => typeof provider.stream === "function")).toBe(true);
    expect(providers.every((provider) => typeof provider.streamSimple === "function")).toBe(true);
  });

  it("keeps the exact Pi OAuth-capable provider set", () => {
    expect(PI_OAUTH_PROVIDER_IDS).toEqual([
      "anthropic",
      "github-copilot",
      "kimi-coding",
      "openai-codex",
      "openrouter",
      "radius",
      "xai",
    ]);
  });

  it("does not expose ungated xAI or Google rows without credentials", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("XAI_API_KEY", "");
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-providers-"));

    const registry = await discoverModels(discoverAuthStorage(agentDir), agentDir);
    const rows = registry.getAll();

    expect(rows.filter((model) => model.provider === "xai")).toEqual([]);
    expect(rows.filter((model) => model.provider === "google")).toEqual([]);
  });
});
