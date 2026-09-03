import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { resetVaultInstallationProfileCacheForTests } from "../vault/installation-profile.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveCanonicalAuthStorePath } from "./auth-profiles/paths.js";
import { resolveCuratedProviderGates } from "./pi-model-discovery.js";

// Fake values throughout: these must never look like a real key.
const PROFILE_KEY = "test-profile-cloud-ollama"; // secret-scan-ok: fixture
const FILE_KEY = "test-file-cloud-ollama"; // secret-scan-ok: fixture
const CONFIG_KEY = "test-config-cloud-ollama"; // secret-scan-ok: fixture

const created: string[] = [];
const savedEnv = { state: process.env.EASY_STATE_DIR, profile: process.env.EASY_VAULT_INSTALLATION_PROFILE };

function makeDirs(): { agentDir: string; stateDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-curated-gate-"));
  created.push(root);
  const agentDir = path.join(root, "agent");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.EASY_STATE_DIR = stateDir;
  return { agentDir, stateDir };
}

function writeCredentialsFile(stateDir: string, value: string): void {
  const dir = resolveCredentialLayout({ stateDir }).stateCredentialsDir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "cloud-ollama-api-key"), value, "utf8");
}

function setConfigKey(value: string | undefined): void {
  setRuntimeConfigSnapshot({
    models: value === undefined ? {} : { providers: { "cloud-ollama": { apiKey: value } } },
  } as never);
}

function writeCloudOllamaProfile(agentDir: string, credential: Record<string, unknown>): void {
  saveAuthProfileStore({ version: 1, profiles: { "cloud-ollama:default": credential } } as never, agentDir);
}

afterEach(async () => {
  clearRuntimeConfigSnapshot();
  resetVaultInstallationProfileCacheForTests();
  // The auth store resolves to one canonical path per process, so a profile
  // written by one case is visible to the next however many temp dirs it makes.
  // Remove it, or these cases silently test each other's fixtures.
  try {
    fs.rmSync(resolveCanonicalAuthStorePath(), { force: true });
  } catch {
    // never written in this case
  }
  process.env.EASY_STATE_DIR = savedEnv.state;
  process.env.EASY_VAULT_INSTALLATION_PROFILE = savedEnv.profile;
  if (savedEnv.state === undefined) {
    delete process.env.EASY_STATE_DIR;
  }
  if (savedEnv.profile === undefined) {
    delete process.env.EASY_VAULT_INSTALLATION_PROFILE;
  }
  for (const dir of created.splice(0)) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

describe("curated gate: the cloud-ollama key source order", () => {
  it("falls back to the config key when the profile and the credentials file are both absent", () => {
    const { agentDir } = makeDirs();
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(agentDir).cloudOllamaApiKey).toBe(CONFIG_KEY);
  });

  it("prefers the credentials file over config", () => {
    const { agentDir, stateDir } = makeDirs();
    writeCredentialsFile(stateDir, FILE_KEY);
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(agentDir).cloudOllamaApiKey).toBe(FILE_KEY);
  });

  it("prefers the auth profile over both", () => {
    const { agentDir, stateDir } = makeDirs();
    writeCloudOllamaProfile(agentDir, { type: "api_key", provider: "cloud-ollama", key: PROFILE_KEY });
    writeCredentialsFile(stateDir, FILE_KEY);
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(agentDir).cloudOllamaApiKey).toBe(PROFILE_KEY);
  });

  // The two negatives, written so a process-level cache in the auth store cannot
  // decide the result: each runs the SAME setup twice and changes only the
  // condition under test, so an always-read-config regression fails the pair.
  it("reads config without a cutover profile and stops reading it with one", () => {
    const withoutCutover = makeDirs();
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(withoutCutover.agentDir).cloudOllamaApiKey).toBe(CONFIG_KEY);

    const withCutover = makeDirs();
    writeCloudOllamaProfile(withCutover.agentDir, {
      type: "api_key",
      provider: "cloud-ollama",
      keyRef: { source: "vault", provider: "easy", id: "itm_test" },
      metadata: { vaultCutover: "easy-vault-v1", vaultCutoverMode: "secure" },
    });
    setConfigKey(CONFIG_KEY);
    // A cutover credential resolves to the vault marker, so the config key is
    // never reached. Pinning the marker rather than "not the config key" keeps
    // this honest about which mechanism does the refusing.
    expect(resolveCuratedProviderGates(withCutover.agentDir).cloudOllamaApiKey).toBe("easy-vault-auth");
  });

  // The guard's OWN live branch. A cutover credential whose conversion is
  // REJECTED never becomes a pi credential, so no vault marker is produced and
  // execution actually reaches readCloudOllamaConfigApiKey. An expired token
  // with a tokenRef is exactly that shape (pi-auth-credentials.ts:31-37 returns
  // null on expiry, whatever the ref). Paired on the marker alone: the two
  // halves differ only in metadata, so the guard is what decides, not the
  // conversion.
  it("ignores config for a rejected cutover credential and reads it without the marker", () => {
    const expiredToken = {
      type: "token",
      provider: "cloud-ollama",
      tokenRef: { source: "vault", provider: "easy", id: "itm_test" },
      expires: 1,
    };

    const withMarker = makeDirs();
    writeCloudOllamaProfile(withMarker.agentDir, {
      ...expiredToken,
      metadata: { vaultCutover: "easy-vault-v1", vaultCutoverMode: "secure" },
    });
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(withMarker.agentDir).cloudOllamaApiKey).toBeUndefined();

    const withoutMarker = makeDirs();
    writeCloudOllamaProfile(withoutMarker.agentDir, expiredToken);
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(withoutMarker.agentDir).cloudOllamaApiKey).toBe(CONFIG_KEY);
  });

  it("reads config on a legacy-compatible install and refuses it on a vault-native one", () => {
    const legacy = makeDirs();
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(legacy.agentDir).cloudOllamaApiKey).toBe(CONFIG_KEY);

    const native = makeDirs();
    process.env.EASY_VAULT_INSTALLATION_PROFILE = "vault-native";
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(native.agentDir).cloudOllamaApiKey).toBeUndefined();
  });
});
