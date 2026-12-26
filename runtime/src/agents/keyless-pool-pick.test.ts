import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEV_FAKE_PROVIDER_ID } from "../canon/fixture-providers.js";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import { recheckAuthSingleStoreEnabled } from "./auth-profiles/paths.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { keylessPickRunsInDefaultPool } from "./keyless-pool-pick.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "./providers/store.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { flushRouterCaches } from "./routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "./routing/store.js";

const STORE: AuthProfileStore = {
  version: 1,
  profiles: { "anthropic:work": { type: "api_key", provider: "anthropic", key: "k-a" } }, // secret-scan-ok: inert fixture
};

let dir = "";

function row(id: string, extra: Partial<ModelDefinitionConfig> = {}): ModelDefinitionConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_768,
    maxTokens: 4096,
    ...extra,
  };
}

/** Whether the pick runs, with its provider on this machine and listed in Default Pool. */
function runs(params: {
  provider: string;
  model?: string;
  entry?: Partial<ModelProviderConfig>;
  row?: Partial<ModelDefinitionConfig>;
  pick?: Parameters<typeof keylessPickRunsInDefaultPool>[0]["pick"];
}): boolean {
  const { provider, model = "small-model" } = params;
  writeAccountPool({
    id: "default",
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work", `${provider}:config`],
    strategy: { kind: "inherit" },
  });
  const cfg: PlayerOneConfig = {
    models: {
      providers: {
        [provider]: {
          baseUrl: "http://127.0.0.1:8080/v1",
          api: "openai-completions",
          models: [row(model, params.row), row("another-model")],
          ...params.entry,
        },
      },
    },
  };
  flushRouterCaches();
  return keylessPickRunsInDefaultPool({
    cfg,
    store: STORE,
    provider,
    model,
    poolId: "default",
    pick: { modelOverride: model, ...params.pick },
  });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "keyless-pool-pick-"));
  vi.stubEnv("PLAYER_ONE_STATE_DIR", dir);
  vi.stubEnv("PLAYER_ONE_AGENT_DIR", dir);
  vi.stubEnv("PLAYER_ONE_AUTH_SINGLE_STORE", "0");
  recheckAuthSingleStoreEnabled();
  clearRuntimeAuthProfileStoreSnapshots();
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  setProviderExtensionInstalledResolver(() => true);
});

afterEach(() => {
  setProviderExtensionInstalledResolver(undefined);
  closeRoutingStore();
  closeProvidersStore();
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  vi.unstubAllEnvs();
  recheckAuthSingleStoreEnabled();
  clearRuntimeAuthProfileStoreSnapshots();
  flushRouterCaches();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a picked model on this machine that needs no key", () => {
  it.each([
    ["a local server", { provider: "local-llm" }],
    ["a model a local Ollama runs itself", { provider: "ollama", model: "llama3:8b" }],
    ["a local model with cloud in its name only", { provider: "ollama", model: "cloud-coder:7b" }],
    [
      "one beside a Converse model it isn't",
      { provider: "local-llm", entry: { models: [row("small-model"), row("x", { api: "bedrock-converse-stream" })] } },
    ],
  ])("runs: %s", (_label, pick) => {
    expect(runs(pick)).toBe(true);
  });

  it.each(["google-vertex", "anthropic-vertex"])("doesn't run on the host's Google login: %s", (provider) => {
    expect(runs({ provider })).toBe(false);
  });

  it.each(["amazon-bedrock", "bedrock", "aws-bedrock"])("doesn't run on the host's AWS login: %s", (provider) => {
    expect(runs({ provider })).toBe(false);
  });

  it("doesn't let a test fixture's id past the fixtures' own check", () => {
    expect(runs({ provider: DEV_FAKE_PROVIDER_ID })).toBe(false);
  });

  it("doesn't run on a provider set to sign with the AWS login", () => {
    expect(runs({ provider: "ollama", entry: { auth: "aws-sdk" } })).toBe(false);
  });

  it.each([
    ["the provider", { entry: { api: "bedrock-converse-stream" as const } }],
    ["the model", { row: { api: "bedrock-converse-stream" as const } }],
  ])("doesn't run over the Converse API, set on %s", (_label, on) => {
    expect(runs({ provider: "local-llm", ...on })).toBe(false);
  });

  it.each(["kimi-k2.7-code:cloud", "gpt-oss:120b-cloud", "Kimi-K2.7-Code:Cloud"])(
    "doesn't run a model a local Ollama passes on to Ollama Cloud: %s",
    (model) => {
      expect(runs({ provider: "ollama", model })).toBe(false);
    },
  );
});

describe("the account saved beside the pick", () => {
  const authProfileOverride = "anthropic:work";

  it.each([
    ["placed by Arc", { authProfileOverride, authProfileOverrideSource: "auto" as const }],
    [
      "placed by Arc, on an older row that doesn't say who chose it",
      { authProfileOverride, authProfileOverrideCompactionCount: 0 },
    ],
  ])("leaves the pick to run: %s", (_label, pick) => {
    expect(runs({ provider: "local-llm", pick })).toBe(true);
  });

  it.each([
    ["chosen by a person", { authProfileOverride, authProfileOverrideSource: "user" as const }],
    ["chosen by a person, on an older row", { authProfileOverride }],
    ["named in the pick itself", { modelOverride: "small-model@local-llm:key" }],
  ])("is the one to answer: %s", (_label, pick) => {
    expect(runs({ provider: "local-llm", pick })).toBe(false);
  });
});
