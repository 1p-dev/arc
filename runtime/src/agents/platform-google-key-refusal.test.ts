/**
 * The platform's Google key on the gateway is never the operator's Google account.
 *
 * Kubernetes tenants can carry GOOGLE_API_KEY in the gateway's environment. It is
 * the name the platform gives Fold's Gemini embedding key, and a copy was left in
 * the shared tenant secret the gateway imports (vault/platform-credential-env.ts).
 * It showed on the Accounts page as a Google account beside the operator's own,
 * and each reader pinned here could spend it: a chat or model turn, a rotation
 * after the operator's own key ran out of quota, a models.json marker written
 * before this change, and the provider list, which also counted it as a
 * credential. GEMINI_API_KEY stays the operator's environment name.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import googlePlugin from "../../extensions/google/index.js";
import { useBundledProviderPlugins } from "../../test/helpers/bundled-provider-plugins.js";
import type { PlayerOneConfig } from "../config/config.js";
import { buildOpenAICompatibleImageGenerationProvider } from "../image-generation/openai-compatible-provider.js";
import { isImageGenerationProviderConnected } from "../image-generation/runtime.js";
import { isPlatformCredentialEnvironmentKey } from "../vault/platform-credential-env.js";
import type { AuthProfileStore } from "./auth-profiles.js";
import { checkOnboardStatus } from "./auth-profiles/onboard-status.js";
import { collectProviderApiKeys } from "./live-test-keys.js";
import { resolveEnvApiKey } from "./model-auth-env.js";
import { resolveApiKeyForProvider } from "./model-auth.js";

// The Google plugin through vitest's own import, not the plugin loader: when resolveApiKeyForProvider
// refuses GOOGLE_API_KEY and falls through to buildProviderMissingAuthMessageWithPlugin, the loader
// would otherwise jiti-transpile extensions/google/index.ts and the runtime source graph behind it on
// one core (40-120 s cold, timing out on a busy runner; test/helpers/bundled-provider-plugins.ts).
vi.mock("../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googlePlugin]);

// Inert fixtures: neither looks like a real key.
const PLATFORM_KEY = "zq9fold-embedding-key"; // secret-scan-ok: inert fixture
const OPERATOR_KEY = "operator-own-gemini-key"; // secret-scan-ok: inert fixture

const emptyStore = (): AuthProfileStore => ({ version: 1, profiles: {} });

/** The gateway's environment on a tenant with the leftover key and no operator env key. */
function platformKeyOnly(): void {
  vi.stubEnv("GOOGLE_API_KEY", PLATFORM_KEY);
  vi.stubEnv("GEMINI_API_KEY", "");
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GOOGLE_API_KEY is a platform credential", () => {
  it("is classified as one under any spelling, and GEMINI_API_KEY is not", () => {
    expect(isPlatformCredentialEnvironmentKey("GOOGLE_API_KEY")).toBe(true);
    expect(isPlatformCredentialEnvironmentKey(" google_api_key ")).toBe(true);
    expect(isPlatformCredentialEnvironmentKey("GEMINI_API_KEY")).toBe(false);
  });
});

describe("no model request authenticates with the platform's Google key", () => {
  it("finds no Google key in the environment: not for a turn, not at stream time", async () => {
    platformKeyOnly();
    expect(resolveEnvApiKey("google")).toBeNull();
    await expect(resolveApiKeyForProvider({ provider: "google", store: emptyStore() })).rejects.toThrow(
      /No API key found for provider "google"/,
    );
  });

  it("still offers the operator's own GEMINI_API_KEY for import", () => {
    vi.stubEnv("GOOGLE_API_KEY", PLATFORM_KEY);
    vi.stubEnv("GEMINI_API_KEY", OPERATOR_KEY);
    expect(resolveEnvApiKey("google")?.apiKey).toBe(OPERATOR_KEY);
  });

  it("is never a live test's key either", () => {
    platformKeyOnly();
    // The live harness's own key reader (no product path rotates environment keys any more).
    expect(collectProviderApiKeys("google")).toEqual([]);
    // The platform's Groq key, Player One Voice's, is refused the same way.
    vi.stubEnv("GROQ_API_KEY", PLATFORM_KEY);
    expect(collectProviderApiKeys("groq")).toEqual([]);
  });

  it("still rotates onto the operator's own environment keys", () => {
    vi.stubEnv("GOOGLE_API_KEY", PLATFORM_KEY);
    vi.stubEnv("GEMINI_API_KEY", OPERATOR_KEY);
    expect(collectProviderApiKeys("google")).toEqual([OPERATOR_KEY]);
  });
});

describe("a custom image provider never takes a key from the environment", () => {
  it("a connection named google with only GOOGLE_API_KEY, or the operator's GEMINI_API_KEY, is not connected", () => {
    const cfg = {
      models: {
        providers: { google: { baseUrl: "https://images.example.invalid/v1", api: "openai-completions", models: [] } },
      },
    } as unknown as PlayerOneConfig;
    const provider = buildOpenAICompatibleImageGenerationProvider("google");
    platformKeyOnly();
    expect(isImageGenerationProviderConnected({ provider, cfg, authStore: emptyStore() })).toBe(false);
    // An environment key is never used to call a provider (one-provider-connection, phase 5).
    vi.stubEnv("GEMINI_API_KEY", OPERATOR_KEY);
    expect(isImageGenerationProviderConnected({ provider, cfg, authStore: emptyStore() })).toBe(false);
  });

  it("the adapter called without its connection refuses, and sends nothing", async () => {
    platformKeyOnly();
    const provider = buildOpenAICompatibleImageGenerationProvider("google");
    await expect(
      provider.generateImage({
        provider: "google",
        model: "image-model",
        prompt: "a lighthouse",
        cfg: {} as PlayerOneConfig,
      }),
    ).rejects.toThrow(/connection was not resolved/);
  });
});

describe("the operator's provider list never shows the platform's Google key", () => {
  let tmpDir: string;
  let stateDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "platform-google-key-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    const configPath = path.join(stateDir, "1p.json");
    fs.writeFileSync(configPath, "{}\n", "utf-8");
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "XAI_API_KEY"]) {
      vi.stubEnv(name, "");
    }
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists no Google account, previews nothing and counts no credential", () => {
    platformKeyOnly();
    const status = checkOnboardStatus(stateDir);
    expect(status.providers.map((row) => row.id)).not.toContain("env:GOOGLE_API_KEY");
    expect(status.providers.filter((row) => row.canonicalProvider === "google")).toEqual([]);
    expect(status.sources).not.toContain("env:GOOGLE_API_KEY");
    expect(status.hasCredentials).toBe(false);
    // The masked preview is the first six characters and the last four.
    expect(JSON.stringify(status)).not.toContain(PLATFORM_KEY.slice(0, 6));
  });

  it("still lists the operator's own GEMINI_API_KEY, ready to import, and counts it as no connection", () => {
    vi.stubEnv("GOOGLE_API_KEY", PLATFORM_KEY);
    vi.stubEnv("GEMINI_API_KEY", OPERATOR_KEY);
    const status = checkOnboardStatus(stateDir);
    const googleRows = status.providers.filter((row) => row.canonicalProvider === "google");
    expect(googleRows.map((row) => row.id)).toEqual(["env:GEMINI_API_KEY"]);
    expect(googleRows[0]?.migratable).toBe(true);
    // A key in the environment never calls a provider (one-provider-connection, phase 7): the gate stays.
    expect(status.hasCredentials).toBe(false);
  });
});
