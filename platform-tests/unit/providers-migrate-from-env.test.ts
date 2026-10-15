import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeOperatorScopesForMethod,
  isGatewayMethodClassified,
  resolveRequiredOperatorScopeForMethod,
} from "../../runtime/src/gateway/method-scopes.js";
import { listGatewayMethods } from "../../runtime/src/gateway/server-methods-list.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import { providerVaultSourceId } from "../../runtime/src/vault/provider-credentials.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

/**
 * U2 pins for the onboard-auth cut: the env->store credential migration behind
 * `providers.migrateFromEnv`. Against the PLUGIN implementation, green where it
 * sits.
 *
 * This handler had NO test of its own, and it is the one path in the chunk that
 * MOVES A CREDENTIAL. The contract that matters is not the happy path but the
 * refusals and the ordering:
 *
 *   - it never overwrites a profile the operator may have set more recently;
 *   - the credential lands FIRST and the config cleanup is best-effort second,
 *     so a failed cleanup cannot lose a key;
 *   - `bakedEnvRemains` is how an operator learns a live env value survived,
 *     which is inert (auth-profiles wins at dispatch) but must still be said.
 *
 * The key goes into the vault through the server-side provider writer, and the
 * provider is connected through `providers.connect` over loopback with the
 * vault reference -- the same locked path the Settings card uses, which refuses
 * raw keys. The loopback client is mocked here; the suite that drives the real
 * `providers.connect` is runtime/src/gateway/server-methods/
 * providers-migrate-from-env.test.ts. This one once pinned the raw key on the
 * connect params, which is how every Migrate click came to fail unnoticed.
 */

const operator = {
  principalType: "operator",
  principalId: "migrate-test",
  operator: true,
  consumer: "migrate-test",
  purpose: "inspect migrated provider keys",
} as const;

async function migratedItem(provider: string) {
  return await (await getVaultService()).findImportedItem(operator, providerVaultSourceId(provider, "default"));
}

async function migratedKey(provider: string): Promise<string | undefined> {
  const item = await migratedItem(provider);
  if (!item) return undefined;
  const material = await (await getVaultService()).readManagedMaterialForValidation(operator, item.id);
  return material.toString("utf8");
}

const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
let connectResult: Record<string, unknown> = { profileId: "openai:default" };
let connectThrows: Error | null = null;
let onboardProviders: Array<{ provider: string; source: string }> = [];

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  // The handler is a RUNTIME module since chunk 11 unit 2, so it imports the
  // loopback client directly and a mock of `player-one/plugin-sdk/player-one-gateway` would
  // be inert. Enumerated, because `importOriginal` on the real client drags the
  // session tools in and fails at import.
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        requests.push({ method, params });
        if (connectThrows) throw connectThrows;
        return connectResult;
      },
    }),
}));

vi.mock("../../runtime/src/agents/auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  checkOnboardStatus: () => ({ providers: onboardProviders }),
}));

const { handleMigrateProviderFromEnv } = await import(
  "../../runtime/src/agents/auth-profiles/migrate-from-env.js"
);

const METHOD = "providers.migrateFromEnv";

let tmpDir: string;
let stateDir: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function makeLog() {
  const lines: string[] = [];
  return { lines, info: (m: string) => lines.push(m), warn: (m: string) => lines.push(m) };
}

function writeConfig(body: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(body, null, 2)}\n`, "utf-8");
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "providers-migrate-"));
  stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  configPath = path.join(stateDir, "1p.json");
  writeConfig({});
  requests.length = 0;
  connectResult = { profileId: "openai:default" };
  connectThrows = null;
  onboardProviders = [];
  for (const key of [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_AGENT_FILES",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "HOME",
    "USERPROFILE",
  ]) {
    savedEnv.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_AGENT_FILES = "off";
  process.env.HOME = tmpDir;
  process.env.USERPROFILE = tmpDir;
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(stateDir, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-key",
      keys: { "test-key": Buffer.alloc(32, 41) },
      protection: "memory",
    }),
    env: {},
  });
});

afterEach(() => {
  closeVaultRuntimeForTests();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("handleMigrateProviderFromEnv refusals", () => {
  it("requires a provider", async () => {
    await expect(
      handleMigrateProviderFromEnv({ provider: "  ", stateDir, log: makeLog() }),
    ).resolves.toEqual({ ok: false, error: "provider is required" });
    expect(requests).toEqual([]);
  });

  it("refuses a provider with no known env-var credential, and names it", async () => {
    const result = await handleMigrateProviderFromEnv({
      provider: "not-a-provider",
      stateDir,
      log: makeLog(),
    });
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain("not-a-provider");
    expect(requests).toEqual([]);
  });

  it("does nothing when there is neither a stored profile nor an env value", async () => {
    await expect(
      handleMigrateProviderFromEnv({ provider: "openai", stateDir, log: makeLog() }),
    ).resolves.toEqual({
      ok: true,
      migrated: false,
      provider: "openai",
      configEnvRemoved: false,
      bakedEnvRemains: false,
    });
    expect(requests).toEqual([]);
  });

  it("NEVER stores the platform's GOOGLE_API_KEY as the operator's Google account", async () => {
    // On a tenant gateway GOOGLE_API_KEY is Fold's embedding key, left in the
    // shared tenant secret (runtime/src/vault/platform-credential-env.ts).
    // MIGRATE on Google must not carry it into the operator's store.
    process.env.GOOGLE_API_KEY = "fixture-platform-google-key"; // secret-scan-ok: fixture
    await expect(
      handleMigrateProviderFromEnv({ provider: "google", stateDir, log: makeLog() }),
    ).resolves.toEqual({
      ok: true,
      migrated: false,
      provider: "google",
      configEnvRemoved: false,
      bakedEnvRemains: false,
    });
    expect(requests).toEqual([]);
  });

  it("still migrates the operator's own GEMINI_API_KEY for Google", async () => {
    process.env.GOOGLE_API_KEY = "fixture-platform-google-key"; // secret-scan-ok: fixture
    process.env.GEMINI_API_KEY = "fixture-operator-gemini-key"; // secret-scan-ok: fixture
    connectResult = { profileId: "google:default" };
    const result = await handleMigrateProviderFromEnv({ provider: "google", stateDir, log: makeLog() });
    expect(result).toMatchObject({ ok: true, migrated: true, profileId: "google:default" });
    expect(await migratedKey("google")).toBe("fixture-operator-gemini-key");
    expect(JSON.stringify(requests)).not.toContain("fixture-platform-google-key");
  });

  it("NEVER overwrites a provider that already has a stored profile", async () => {
    // The operator may have connected it more recently than the env var. This
    // is the refusal that makes the whole operation safe to retry.
    onboardProviders = [{ provider: "openai", source: "profile" }];
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({ ok: true, migrated: false, profileId: "openai:default" });
    expect(requests.map((r) => r.method)).not.toContain("providers.connect");
    expect(await migratedItem("openai")).toBeUndefined();
  });
});

describe("handleMigrateProviderFromEnv stores in the vault and connects by reference", () => {
  it("connects with the vault reference, never the key", async () => {
    // `providers.connect` refuses raw keys from every caller, this one included,
    // so the key goes into the vault first and only its reference crosses.
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    const log = makeLog();
    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log,
    });

    expect(result).toMatchObject({ ok: true, migrated: true, profileId: "openai:default" });
    const item = await migratedItem("openai");
    expect(await migratedKey("openai")).toBe("sk-live-not-a-real-key");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.method).toBe("providers.connect");
    expect(requests[0]!.params).toEqual({
      provider: { id: "openai", type: "openai" },
      credentialRef: { source: "vault", provider: "player-one", id: item!.id },
      profileLabel: "default",
    });
    expect(JSON.stringify({ requests, result, lines: log.lines })).not.toContain("sk-live-not-a-real-key");
  });

  it("reports the failure, takes back its vault item and writes no config when the connect call fails", async () => {
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    connectThrows = new Error("gateway unavailable");
    const before = fs.readFileSync(configPath, "utf-8");

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toMatch(/stays in the environment, where it keeps working/);
    expect((result as { error: string }).error).toContain("gateway unavailable");
    expect((result as { error: string }).error).not.toContain("sk-live-not-a-real-key");
    expect(await migratedItem("openai")).toBeUndefined();
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
  });

  it("removes the env.vars entry after storing, and drops an emptied env block", async () => {
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    writeConfig({ env: { vars: { OPENAI_API_KEY: "sk-live-not-a-real-key" } } });

    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({ ok: true, migrated: true, configEnvRemoved: true });

    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    // The whole `env` block goes when its last var does -- an empty one is not
    // schema-valid decoration, it is noise in the operator's file.
    expect(config.env).toBeUndefined();
  });

  it("says bakedEnvRemains when a live env value could not be removed from config", async () => {
    // Nothing in config to delete, but the value is live: it is baked into the
    // container or unit env, survives reboots, and the store credential
    // overrides it. Inert, and the operator is told anyway.
    process.env.OPENAI_API_KEY = "sk-live-not-a-real-key";
    const result = await handleMigrateProviderFromEnv({
      provider: "openai",
      stateDir,
      log: makeLog(),
    });
    expect(result).toMatchObject({
      ok: true,
      migrated: true,
      configEnvRemoved: false,
      bakedEnvRemains: true,
    });
  });
});

describe("the providers.migrateFromEnv RPC contract", () => {
  it("authorizes exactly as it does today: WRITE, denied to a read-only client", () => {
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.write"])).toEqual({ allowed: true });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.read"])).toEqual({
      allowed: false,
      missingScope: "operator.write",
    });
    expect(authorizeOperatorScopesForMethod(METHOD, ["operator.admin"])).toEqual({ allowed: true });
  });

  it("is now CLASSIFIED and ADVERTISED, which is what making it core requires", () => {
    // Both flipped in the cut, and both had to. A core handler must be
    // classified or `method-scopes.test.ts` fails on an unclassified
    // `coreGatewayHandlers` key; and `listGatewayMethods()` is BASE_METHODS +
    // named handler-map keys, NOT `coreGatewayHandlers`, so a method leaving
    // the plugin drops out of the hello frame's `features.methods` unless it is
    // named there. Chunk 09 lost 31 names exactly that way.
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBe("operator.write");
    expect(isGatewayMethodClassified(METHOD)).toBe(true);
    expect(listGatewayMethods()).toContain(METHOD);
  });

  it("stayed WRITE rather than joining its admin-gated providers.* siblings", () => {
    // `providers.connect` and the rest of the family are ADMIN. This one
    // resolved to the WRITE default while plugin-registered, and the migration
    // ratchet is that it resolves to exactly what it resolved to before --
    // tightening it here would lock out every operator client that can call it
    // today. Recorded so the difference reads as deliberate, not as an
    // oversight in the scope table.
    expect(resolveRequiredOperatorScopeForMethod("providers.connect")).toBe("operator.admin");
    expect(resolveRequiredOperatorScopeForMethod(METHOD)).toBe("operator.write");
  });
});
