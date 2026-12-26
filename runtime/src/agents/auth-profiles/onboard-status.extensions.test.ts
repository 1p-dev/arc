/**
 * T-1205 Step 4 (`03-step-6-data-driven-ui.md` §2B): verify `checkOnboardStatus`
 * derives `extensionStatus`, `missingExtensionHint`, `headerChipMode`, `providerDisplay`,
 * keyless config providers, and env-import filtering from active plugin manifests.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePlayerOneCanonicalAuthDir } from "../../canon/paths.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../providers/store.js";
import { checkOnboardStatus, type ActiveProviderManifestEntry } from "./onboard-status.js";

const TEST_KEY = "inert-test-key"; // secret-scan-ok: inert fixture
const TEST_TOKEN = "inert-oauth-access"; // secret-scan-ok: inert fixture

const ANTHROPIC_API_BASE: ActiveProviderManifestEntry = {
  id: "anthropic",
  origin: "bundled",
  providers: ["anthropic"],
  providerLabels: { anthropic: "Anthropic" },
  providerAuthEnvVars: { anthropic: ["ANTHROPIC_API_KEY"] },
  providerAuthChoices: [
    {
      provider: "anthropic",
      method: "api-key",
      kind: "api_key",
      choiceId: "apiKey",
    },
  ],
  uiMeta: {
    displayName: "Claude",
    logo: "anthropic",
    familyId: "anthropic",
    headerChipMode: "none",
  },
};

const ANTHROPIC_SUBSCRIPTION_ATTACHMENT: ActiveProviderManifestEntry = {
  id: "anthropic-subscription",
  origin: "config",
  operatorExtension: true,
  providers: [],
  providerAttachments: ["anthropic"],
  providerSignIn: {
    anthropic: { webOAuth: true, refreshOAuth: true, accountIdentity: true },
  },
  providerUsage: {
    anthropic: { authMode: "oauth-accounts" },
  },
  connectCards: [
    {
      cardId: "claude-code",
      title: "Claude Subscription",
      auth: "oauth",
      quickAdd: true,
      oauthProviderLabel: "Claude",
    },
  ],
  uiMeta: {
    headerChipMode: "usage",
  },
};

const CLIPROXY_MANIFEST: ActiveProviderManifestEntry = {
  id: "cliproxy",
  origin: "bundled",
  providers: ["cliproxy"],
  providerLabels: { cliproxy: "CLIProxyAPI" },
  providerUsage: { cliproxy: { authMode: "router-management", cooldownMeter: false } },
};

const OLLAMA_MANIFEST: ActiveProviderManifestEntry = {
  id: "ollama",
  origin: "bundled",
  providers: ["ollama"],
  providerLabels: { ollama: "Ollama" },
  providerCatalogWithoutAuth: true,
  uiMeta: {
    displayName: "Ollama",
    logo: "ollama",
    familyId: "ollama",
    headerChipMode: "token-count",
  },
};

describe("onboard.status: manifest-driven extension status & UI metadata (Step 4)", () => {
  let tmpDir: string;
  let stateDir: string;
  let authDir: string;
  let configPath: string;

  function writeProfiles(profiles: Record<string, unknown>): void {
    fs.writeFileSync(path.join(authDir, "auth-profiles.json"), JSON.stringify({ version: 1, profiles }), "utf-8");
  }

  function writeConfig(cfg: Record<string, unknown>): void {
    fs.writeFileSync(configPath, JSON.stringify(cfg), "utf-8");
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-ext-meta-"));
    stateDir = path.join(tmpDir, "state");
    fs.mkdirSync(path.join(stateDir, "agents", "default", "agent"), { recursive: true });
    configPath = path.join(stateDir, "1p.json");
    writeConfig({});
    vi.stubEnv("PLAYER_ONE_STATE_DIR", stateDir);
    vi.stubEnv("PLAYER_ONE_CONFIG_PATH", configPath);
    vi.stubEnv("HOME", tmpDir);
    vi.stubEnv("USERPROFILE", tmpDir);
    authDir = resolvePlayerOneCanonicalAuthDir();
    fs.mkdirSync(authDir, { recursive: true });
    setProvidersDbPathForTests(path.join(stateDir, "providers.db"));
  });

  afterEach(() => {
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("marks shared-ID OAuth profile extension_not_installed when subscription attachment is unmounted while keeping API key installed", () => {
    writeProfiles({
      "anthropic:default": {
        type: "oauth",
        provider: "anthropic",
        access: TEST_TOKEN,
        refresh: "inert-refresh",
        expires: Date.now() + 3600_000,
      },
      "anthropic:api-key": {
        type: "api_key",
        provider: "anthropic",
        key: TEST_KEY,
      },
    });

    const withoutSub = checkOnboardStatus(stateDir, {
      activePlugins: [ANTHROPIC_API_BASE],
    });

    const oauthRow = withoutSub.providers.find((row) => row.id === "anthropic:default");
    const apiRow = withoutSub.providers.find((row) => row.id === "anthropic:api-key");
    expect(oauthRow?.extensionStatus).toBe("extension_not_installed");
    expect(oauthRow?.missingExtensionHint).toBe("Claude subscription extension is not installed.");
    expect(oauthRow?.missingExtensionHint).not.toContain("anthropic:default");
    expect(oauthRow?.headerChipMode).toBe("none");
    expect(oauthRow?.providerDisplay).toEqual({
      displayName: "Claude",
      logo: "anthropic",
      familyId: "anthropic",
    });

    expect(apiRow?.extensionStatus).toBe("installed");
    expect(apiRow?.missingExtensionHint).toBeUndefined();
    expect(apiRow?.headerChipMode).toBe("none");

    const withSub = checkOnboardStatus(stateDir, {
      activePlugins: [ANTHROPIC_API_BASE, ANTHROPIC_SUBSCRIPTION_ATTACHMENT],
    });
    const oauthWithSub = withSub.providers.find((row) => row.id === "anthropic:default");
    expect(oauthWithSub?.extensionStatus).toBe("installed");
    expect(oauthWithSub?.missingExtensionHint).toBeUndefined();
    expect(oauthWithSub?.headerChipMode).toBe("usage");
  });

  it("keeps :via:cliproxy: accounts installed when direct provider extension is unmounted, and marks absent when cliproxy unmounts", () => {
    writeProfiles({
      "cliproxy:default": {
        type: "api_key",
        provider: "cliproxy",
        key: TEST_KEY,
      },
      "anthropic:via:cliproxy:a1": {
        type: "api_key",
        provider: "anthropic",
        key: TEST_KEY,
        accountKind: "subscription",
        servedModels: ["claude-sonnet-4-6"],
        servedKinds: ["chat"],
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a1",
          ref: "auth-idx-1",
          label: "CLIProxyAPI",
        },
      },
    });

    const directUnmounted = checkOnboardStatus(stateDir, {
      activePlugins: [CLIPROXY_MANIFEST],
    });
    const viaRowMounted = directUnmounted.providers.find((row) => row.id === "anthropic:via:cliproxy:a1");
    expect(viaRowMounted?.extensionStatus).toBe("installed");
    expect(viaRowMounted?.headerChipMode).toBe("usage");

    const cliproxyUnmounted = checkOnboardStatus(stateDir, {
      activePlugins: [],
    });
    const viaRowAbsent = cliproxyUnmounted.providers.find((row) => row.id === "anthropic:via:cliproxy:a1");
    expect(viaRowAbsent?.extensionStatus).toBe("extension_not_installed");
    expect(viaRowAbsent?.missingExtensionHint).toBe("CLIProxyAPI extension is not installed.");
    expect(viaRowAbsent?.missingExtensionHint).not.toContain("via:cliproxy:a1");
  });

  it("marks standalone unmounted extension (openai-codex) absent and hides uninstalled env vars", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "fixture-env-test-value-not-a-secret");
    writeProfiles({
      "openai-codex:default": {
        type: "oauth",
        provider: "openai-codex",
        access: TEST_TOKEN,
        refresh: "inert-refresh",
        expires: Date.now() + 3600_000,
      },
    });

    const status = checkOnboardStatus(stateDir, {
      activePlugins: [],
    });
    expect(status.providers.find((row) => row.id === "env:ANTHROPIC_API_KEY")).toBeUndefined();
    const codexRow = status.providers.find((row) => row.id === "openai-codex:default");
    expect(codexRow?.extensionStatus).toBe("extension_not_installed");
    expect(codexRow?.missingExtensionHint).toBe("ChatGPT subscription extension is not installed.");
    expect(codexRow?.extensionRetired).toBeUndefined();
  });

  it("ignores a stored google-gemini-cli OAuth profile on upgrade with a plain retired notice (D-1215)", async () => {
    const { formatMissingExtensionError, isCredentialExtensionInstalled, isOAuthExtensionInstalled } =
      await import("./extension-ready.js");
    const cred = {
      type: "oauth" as const,
      provider: "google-gemini-cli",
      access: TEST_TOKEN,
      refresh: "inert-refresh",
      expires: Date.now() + 3600_000,
    };
    writeProfiles({ "google-gemini-cli:default": cred });

    const status = checkOnboardStatus(stateDir, {
      activePlugins: [],
    });
    const row = status.providers.find((entry) => entry.id === "google-gemini-cli:default");
    expect(row?.extensionStatus).toBe("extension_not_installed");
    expect(row?.extensionRetired).toBe(true);
    expect(row?.missingExtensionHint).toBe(
      "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.",
    );
    expect(isOAuthExtensionInstalled("google-gemini-cli", () => false)).toBe(false);
    expect(isCredentialExtensionInstalled(cred, { isExtensionInstalled: () => false })).toBe(false);
    expect(formatMissingExtensionError(cred, "google-gemini-cli:default")).toBe(
      "Gemini CLI sign-in is no longer supported. Use Antigravity or a Google Gemini API key instead.",
    );
  });

  it("says what Vertex uses instead of a saved API key, and never advises an extension for it", async () => {
    const {
      formatMissingExtensionError,
      formatMissingExtensionFallbackRefusal,
      formatPinnedMissingExtensionRefusal,
      missingExtensionHintForCredential,
    } = await import("./extension-ready.js");
    const { presentTerminalModelFailure } = await import("../model-fallback-failure.js");
    const reason = "Claude on Vertex AI uses this computer's Google Cloud login, not an API key";
    const cred = { type: "api_key" as const, provider: "anthropic-vertex", key: TEST_KEY };
    writeProfiles({ "anthropic-vertex:default": cred });

    const row = checkOnboardStatus(stateDir, { activePlugins: [] }).providers.find(
      (entry) => entry.id === "anthropic-vertex:default",
    );
    expect(row?.extensionStatus).toBe("extension_not_installed");
    expect(row?.missingExtensionHint).toBe(`${reason}.`);
    expect(row?.keyNeverUsed).toBe(true);
    expect(row?.extensionRetired).toBeUndefined();

    const refusal = formatPinnedMissingExtensionRefusal(cred);
    expect(refusal).toContain(reason);
    expect(formatMissingExtensionFallbackRefusal("anthropic-vertex")).toBe(refusal);
    const card = presentTerminalModelFailure({
      attempts: [
        {
          provider: "anthropic-vertex",
          model: "model-x",
          error: refusal,
          reason: "auth_permanent",
          code: "extension_not_installed",
        },
      ],
    });
    expect(card.title).toBe("This API key can't be used");
    // Said of a saved key alone: a sign-in held on a paired computer keeps its own hint.
    expect(
      missingExtensionHintForCredential({
        type: "machine",
        provider: "anthropic-vertex",
        nodeId: "node-1",
        status: "signed-in",
        statusAt: 1,
      }),
    ).toBe('the "anthropic-vertex" machine sign-in extension is not installed');
    for (const text of [refusal, formatMissingExtensionError(cred), card.title, card.message, card.remedy]) {
      expect(text).not.toMatch(/extension/i);
    }
  });

  it("derives keyless config providers from manifest providerCatalogWithoutAuth and skips keyless curated entries without a hardcoded list", () => {
    writeProfiles({});
    writeConfig({
      models: {
        providers: {
          anthropic: {},
          xai: {},
          ollama: { baseUrl: "http://127.0.0.1:11434" },
        },
      },
    });

    const status = checkOnboardStatus(stateDir, {
      activePlugins: [ANTHROPIC_API_BASE, OLLAMA_MANIFEST],
    });
    expect(status.providers.map((row) => row.id)).toEqual(["ollama:config"]);
    expect(status.providers[0]?.extensionStatus).toBe("installed");
    expect(status.providers[0]?.headerChipMode).toBe("token-count");
    expect(status.providers[0]?.providerDisplay?.displayName).toBe("Ollama");
  });
});
