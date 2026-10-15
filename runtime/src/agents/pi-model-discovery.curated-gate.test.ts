import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../test/helpers/models.js";
import { isHandWiredCuratedProvider } from "../catalog/register-curated-providers.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/config.js";
import { resolveCredentialLayout } from "../config/credential-paths.js";
import { getProviderEnvVars } from "../secrets/provider-env-vars.js";
import { resetVaultInstallationProfileCacheForTests } from "../vault/installation-profile.js";
import { saveAuthProfileStore } from "./auth-profiles.js";
import { resolveCanonicalAuthStorePath } from "./auth-profiles/paths.js";
import { resolveCuratedProviderGates } from "./pi-model-discovery.js";
import { KNOWN_PROVIDERS, type KnownProvider } from "./providers/known-providers.js";

// The generic gate reads a provider's env vars from its plugin manifest. The
// fixture providers have no plugin, so each is given one fake env var here;
// every real provider keeps its manifest's list.
const FIXTURE_ENV_SUFFIX = "_FIXTURE_GATE_KEY";

// The auth-id normaliser maps only real plan variants onto their base
// provider; a test that needs a fixture pair adds it here.
const authPairs = vi.hoisted(() => new Map<string, string>());
vi.mock("./provider-id.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-id.js")>();
  return {
    ...actual,
    normalizeProviderIdForAuth: (provider: string) =>
      authPairs.get(provider.trim().toLowerCase()) ?? actual.normalizeProviderIdForAuth(provider),
  };
});
vi.mock("../secrets/provider-env-vars.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../secrets/provider-env-vars.js")>();
  return {
    ...actual,
    getProviderEnvVars: (providerId: string) =>
      providerId.startsWith("player-one-fixture-")
        ? [`${providerId.toUpperCase().replace(/-/g, "_")}${FIXTURE_ENV_SUFFIX}`]
        : actual.getProviderEnvVars(providerId),
  };
});

// Fake values throughout: these must never look like a real key.
const PROFILE_KEY = "test-profile-cloud-ollama"; // secret-scan-ok: fixture
const FILE_KEY = "test-file-cloud-ollama"; // secret-scan-ok: fixture
const CONFIG_KEY = "test-config-cloud-ollama"; // secret-scan-ok: fixture

const created: string[] = [];
const savedEnv = {
  state: process.env.PLAYER_ONE_STATE_DIR,
  profile: process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE,
};

function makeDirs(): { agentDir: string; stateDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r2-curated-gate-"));
  created.push(root);
  const agentDir = path.join(root, "agent");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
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
  process.env.PLAYER_ONE_STATE_DIR = savedEnv.state;
  process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = savedEnv.profile;
  if (savedEnv.state === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  }
  if (savedEnv.profile === undefined) {
    delete process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE;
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
      keyRef: { source: "vault", provider: "player-one", id: "itm_test" },
      metadata: { vaultCutover: "player-one-vault-v1", vaultCutoverMode: "secure" },
    });
    setConfigKey(CONFIG_KEY);
    // A cutover credential resolves to the vault marker, so the config key is
    // never reached. Pinning the marker rather than "not the config key" keeps
    // this honest about which mechanism does the refusing.
    expect(resolveCuratedProviderGates(withCutover.agentDir).cloudOllamaApiKey).toBe("player-one-vault-auth");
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
      tokenRef: { source: "vault", provider: "player-one", id: "itm_test" },
      expires: 1,
    };

    const withMarker = makeDirs();
    writeCloudOllamaProfile(withMarker.agentDir, {
      ...expiredToken,
      metadata: { vaultCutover: "player-one-vault-v1", vaultCutoverMode: "secure" },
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
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    setConfigKey(CONFIG_KEY);
    expect(resolveCuratedProviderGates(native.agentDir).cloudOllamaApiKey).toBeUndefined();
  });
});

describe("curated gate: the generic rule for providers not wired by hand", () => {
  useFixtureCatalogue();

  // The fixture's per-token provider has a catalogue file (the fixture is the
  // catalogue in hand), so the other two conditions decide: a curated
  // KNOWN_PROVIDERS entry and a credential.
  const provider = () => fixtureModel("api-flagship").provider;
  const envVar = () => `${provider().toUpperCase().replace(/-/g, "_")}${FIXTURE_ENV_SUFFIX}`;
  const known = (): KnownProvider => ({
    id: provider(),
    displayName: "Fixture API",
    type: "openai_compat",
    api: "openai-completions",
    baseUrl: "https://fixture.invalid/v1",
    curated: true,
  });
  const gated = (agentDir: string) => resolveCuratedProviderGates(agentDir).gatedProviders.map((entry) => entry.id);

  beforeEach(() => {
    KNOWN_PROVIDERS[provider()] = known();
  });
  afterEach(() => {
    delete KNOWN_PROVIDERS[provider()];
    delete process.env[envVar()];
  });

  it("registers nothing without a credential", () => {
    const { agentDir } = makeDirs();
    expect(gated(agentDir)).not.toContain(provider());
  });

  it("registers the provider from its env var, with its KNOWN_PROVIDERS connection", () => {
    const { agentDir } = makeDirs();
    process.env[envVar()] = "fixture-env-key"; // secret-scan-ok: fixture
    const entry = resolveCuratedProviderGates(agentDir).gatedProviders.find((item) => item.id === provider());
    expect(entry).toEqual({ id: provider(), baseUrl: known().baseUrl, api: known().api });
  });

  it("passes a provider's per-API base URLs through to the registration", () => {
    const { agentDir } = makeDirs();
    const baseUrlByApi = { "anthropic-messages": "https://fixture.invalid/messages" };
    KNOWN_PROVIDERS[provider()] = { ...known(), baseUrlByApi };
    process.env[envVar()] = "fixture-env-key"; // secret-scan-ok: fixture
    const entry = resolveCuratedProviderGates(agentDir).gatedProviders.find((item) => item.id === provider());
    expect(entry?.baseUrlByApi).toEqual(baseUrlByApi);
  });

  it("registers the provider from an auth profile for its id", () => {
    const { agentDir } = makeDirs();
    saveAuthProfileStore(
      {
        version: 1,
        profiles: { [`${provider()}:default`]: { type: "api_key", provider: provider(), key: "fixture-key" } }, // secret-scan-ok: fixture
      } as never,
      agentDir,
    );
    expect(gated(agentDir)).toContain(provider());
  });

  it("lights up a plan variant from a credential stored under its base provider, through the auth-id normaliser", () => {
    // The fixture's plan provider stands for a plan variant whose auth id is
    // the per-token provider: a key stored as `<base>:default` counts for it,
    // and so does the base's env var.
    const plan = fixtureModel("plan-default").provider;
    authPairs.set(plan, provider());
    KNOWN_PROVIDERS[plan] = { ...known(), id: plan, api: "anthropic-messages" };
    try {
      const { agentDir } = makeDirs();
      saveAuthProfileStore(
        {
          version: 1,
          profiles: { [`${provider()}:default`]: { type: "api_key", provider: provider(), key: "fixture-key" } }, // secret-scan-ok: fixture
        } as never,
        agentDir,
      );
      expect(gated(agentDir)).toEqual(expect.arrayContaining([provider(), plan]));
    } finally {
      authPairs.clear();
      delete KNOWN_PROVIDERS[plan];
    }
  });

  it("lights up a plan variant from its base provider's env var, through the auth-id normaliser", () => {
    const plan = fixtureModel("plan-default").provider;
    authPairs.set(plan, provider());
    KNOWN_PROVIDERS[plan] = { ...known(), id: plan, api: "anthropic-messages" };
    try {
      const { agentDir } = makeDirs();
      expect(gated(agentDir)).not.toContain(plan);
      process.env[envVar()] = "fixture-env-key"; // secret-scan-ok: fixture
      expect(gated(agentDir)).toContain(plan);
    } finally {
      authPairs.clear();
      delete KNOWN_PROVIDERS[plan];
    }
  });

  it("skips a KNOWN_PROVIDERS entry that is not marked curated", () => {
    const { agentDir } = makeDirs();
    KNOWN_PROVIDERS[provider()] = { ...known(), curated: false };
    process.env[envVar()] = "fixture-env-key"; // secret-scan-ok: fixture
    expect(gated(agentDir)).not.toContain(provider());
  });

  it("skips a curated KNOWN_PROVIDERS entry with no catalogue file", () => {
    const { agentDir } = makeDirs();
    const absent = `${provider()}-absent`;
    KNOWN_PROVIDERS[absent] = { ...known(), id: absent };
    process.env[`${absent.toUpperCase().replace(/-/g, "_")}${FIXTURE_ENV_SUFFIX}`] = "fixture-env-key"; // secret-scan-ok: fixture
    try {
      expect(gated(agentDir)).not.toContain(absent);
    } finally {
      delete KNOWN_PROVIDERS[absent];
      delete process.env[`${absent.toUpperCase().replace(/-/g, "_")}${FIXTURE_ENV_SUFFIX}`];
    }
  });
});

describe("curated gate: a provider wired by hand never takes the generic rule", () => {
  const handWired = Object.values(KNOWN_PROVIDERS).filter((entry) => isHandWiredCuratedProvider(entry.id));
  const envVars = handWired.flatMap((entry) => getProviderEnvVars(entry.id));
  const saved = new Map(envVars.map((name) => [name, process.env[name]]));

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  it("leaves every hand-wired provider out of gatedProviders, even with its env key set", () => {
    expect(handWired.length).toBeGreaterThan(0);
    expect(envVars.length).toBeGreaterThan(0);
    const { agentDir } = makeDirs();
    for (const name of envVars) {
      process.env[name] = "fixture-env-key"; // secret-scan-ok: fixture
    }
    const ids = resolveCuratedProviderGates(agentDir).gatedProviders.map((entry) => entry.id);
    expect(ids.filter((id) => isHandWiredCuratedProvider(id))).toEqual([]);
  });
});

// GOOGLE_API_KEY on a tenant gateway is the platform's key for Fold's
// embeddings, left in the shared tenant secret (vault/platform-credential-env.ts).
// On its own it must not register Google's models as if the operator had
// connected Google; the operator's GEMINI_API_KEY still does.
describe("curated gate: the platform's Google key connects nothing", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not register Google from GOOGLE_API_KEY alone", () => {
    const { agentDir } = makeDirs();
    vi.stubEnv("GOOGLE_API_KEY", "fixture-platform-google-key"); // secret-scan-ok: fixture
    vi.stubEnv("GEMINI_API_KEY", "");
    expect(resolveCuratedProviderGates(agentDir).registerGoogle).toBe(false);
  });

  it("registers Google from the operator's GEMINI_API_KEY", () => {
    const { agentDir } = makeDirs();
    vi.stubEnv("GOOGLE_API_KEY", "fixture-platform-google-key"); // secret-scan-ok: fixture
    vi.stubEnv("GEMINI_API_KEY", "fixture-operator-gemini-key"); // secret-scan-ok: fixture
    expect(resolveCuratedProviderGates(agentDir).registerGoogle).toBe(true);
  });
});
