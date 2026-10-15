import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileCredential } from "../../agents/auth-profiles/types.js";
import { closeProvidersStore, getProvider, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { StaticVaultKeyProvider, type VaultKeyProvider } from "../../vault/key-provider.js";
import { isVaultCutoverCredential } from "../../vault/migration/cutover-marker.js";
import { providerVaultSourceId } from "../../vault/provider-credentials.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { GatewayRequestHandlers } from "./types.js";

/**
 * Settings -> Providers "Migrate", end to end: the `providers.migrateFromEnv`
 * RPC, its loopback call into the REAL `providers.connect` handler, and a real
 * vault. Only the loopback socket and the auth-profile file writer are
 * replaced; the writer's input is what the real one persists.
 *
 * The earlier suite mocked the loopback client, so it never met the rule that
 * `providers.connect` refuses raw keys from every caller. The migration handed
 * the env key straight to it, and every Migrate click failed with "Raw provider
 * credentials ... are not accepted", for every provider. Wiring the real
 * handler here is the point: on that code every success case below fails.
 */

const loopback = vi.hoisted(() => ({
  handlers: undefined as GatewayRequestHandlers | undefined,
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));
const authWrites = vi.hoisted(() => ({
  upserts: [] as Array<{ profileId: string; credential: AuthProfileCredential }>, // secret-scan-ok: a type, not a value
  unavailable: false,
}));

vi.mock("../loopback/client.js", () => ({
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  // The socket replaced by a direct dispatch into the gateway's own handlers;
  // a refusal rejects as the real client's does, with the error's message.
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    await fn({
      request: async (method: string, params: Record<string, unknown>) => {
        loopback.requests.push({ method, params });
        const handler = loopback.handlers?.[method];
        if (!handler) {
          throw new Error(`unknown method: ${method}`);
        }
        let reply: { ok: boolean; payload?: unknown; error?: { message?: string } } | undefined;
        await handler({
          params,
          respond: (ok: boolean, payload?: unknown, error?: { message?: string }) => {
            reply = { ok, payload, error };
          },
          context: {} as never,
          client: null,
          req: { type: "req", id: "loopback", method },
          isWebchatConnect: () => false,
        });
        if (!reply?.ok) {
          throw new Error(reply?.error?.message ?? "gateway request failed");
        }
        return reply.payload;
      },
    }),
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  upsertAuthProfileWithLock: async (input: {
    profileId: string;
    credential: /* secret-scan-ok */ AuthProfileCredential;
  }) => {
    if (authWrites.unavailable) {
      return null;
    }
    authWrites.upserts.push({ profileId: input.profileId, credential: input.credential }); // secret-scan-ok: captured fixture input
    return { version: 1, profiles: {} };
  },
}));

const { providersHandlers } = await import("./providers.js");
loopback.handlers = providersHandlers;

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "migrate-test",
  operator: true,
  consumer: "migrate-test",
  purpose: "inspect migrated provider keys",
};

const TEST_KEYS = { "test-key": Buffer.alloc(32, 37) };

const ENV_KEYS = [
  "PLAYER_ONE_CONFIG_PATH",
  "OPENAI_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
] as const;

let root: string;
let configPath: string;
const savedEnv = new Map<string, string | undefined>();

function writeConfig(body: Record<string, unknown>): void {
  fs.writeFileSync(configPath, `${JSON.stringify(body, null, 2)}\n`, "utf-8");
}

function useVault(keyProvider: VaultKeyProvider): void {
  setVaultRuntimeOptionsForTests({ dbPath: path.join(root, "vault.db"), keyProvider, env: {} });
}

async function migrate(provider: string) {
  const respond = vi.fn();
  const logLines: string[] = [];
  const log = { info: (m: string) => logLines.push(m), warn: (m: string) => logLines.push(m) };
  await providersHandlers["providers.migrateFromEnv"]({
    params: { provider },
    respond: respond as never,
    context: { logGateway: log } as never,
    client: null,
    req: { type: "req", id: "migrate", method: "providers.migrateFromEnv" },
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledTimes(1);
  const [ok, payload, error] = respond.mock.calls[0] as [
    boolean,
    Record<string, unknown>?,
    { code: string; message: string }?,
  ];
  return { ok, payload, error, logLines, everything: JSON.stringify({ payload, error, logLines }) };
}

async function migratedItem(provider: string) {
  const service = await getVaultService();
  return await service.findImportedItem(operator, providerVaultSourceId(provider, "default"));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-migrate-rpc-"));
  configPath = path.join(root, "1p.json");
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  writeConfig({});
  setProvidersDbPathForTests(path.join(root, "providers.db"));
  useVault(new StaticVaultKeyProvider({ activeKeyId: "test-key", keys: TEST_KEYS, protection: "memory" }));
  loopback.requests.length = 0;
  authWrites.upserts.length = 0;
  authWrites.unavailable = false;
});

afterEach(() => {
  closeVaultRuntimeForTests();
  closeProvidersStore();
  setProvidersDbPathForTests(null);
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  savedEnv.clear();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("providers.migrateFromEnv moves the env key into the vault and connects it by reference", () => {
  it.each([
    {
      provider: "openai",
      envVar: "OPENAI_API_KEY",
      key: "sk-fixture-openai-env-key-0001", // secret-scan-ok: fixture
      env: {},
      baseUrl: "https://api.openai.com/v1",
    },
    {
      // The host's Bedrock region decides where the key connects (it works only there).
      provider: "amazon-bedrock",
      envVar: "AWS_BEARER_TOKEN_BEDROCK",
      key: "ABSKfixture-bedrock-env-key-0001", // secret-scan-ok: fixture
      env: { AWS_REGION: "us-west-2" },
      baseUrl: "https://bedrock-runtime.us-west-2.amazonaws.com",
    },
  ])(
    "$provider: connected from the vault, cut over, env entry removed",
    async ({ provider, envVar, key, env, baseUrl }) => {
      process.env[envVar] = key;
      Object.assign(process.env, env);
      writeConfig({ env: { vars: { [envVar]: key } } });

      const result = await migrate(provider);

      expect(result.error).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(result.payload).toEqual({
        ok: true,
        migrated: true,
        provider,
        profileId: `${provider}:default`,
        configEnvRemoved: true,
        bakedEnvRemains: false,
      });

      // connect received a reference only, never the key.
      expect(loopback.requests.map((request) => request.method)).toEqual(["providers.connect"]);
      const connectParams = loopback.requests[0].params;
      expect(Object.keys(connectParams).toSorted()).toEqual(["credentialRef", "profileLabel", "provider"]);
      expect(JSON.stringify(connectParams)).not.toContain(key);

      // The vault holds the key, for this provider's integration to use.
      const item = await migratedItem(provider);
      expect(item?.metadata.provenance?.provider).toBe(provider);
      expect(connectParams.credentialRef).toEqual({ source: "vault", provider: "player-one", id: item!.id });
      const service = await getVaultService();
      const material = await service.resolveForIntegration(
        {
          principalType: "integration",
          principalId: `provider:${provider}`,
          consumer: `provider:${provider}`,
          purpose: "provider credential use",
        },
        item!.id,
      );
      expect(material.toString("utf8")).toBe(key);

      // The account holds the reference, no plaintext, and is cut over: the env
      // fallback is off for it.
      expect(authWrites.upserts).toHaveLength(1);
      const written = authWrites.upserts[0];
      expect(written.profileId).toBe(`${provider}:default`);
      expect(written.credential).toMatchObject({ type: "api_key", provider, keyRef: connectParams.credentialRef });
      expect(JSON.stringify(written.credential)).not.toContain(key);
      expect(isVaultCutoverCredential(written.credential)).toBe(true);

      // The connection is saved, at the endpoint the key works at.
      expect(getProvider(provider)).toMatchObject({ id: provider, baseUrl });

      // The config entry is gone, with the env block it emptied.
      expect(JSON.parse(fs.readFileSync(configPath, "utf-8")).env).toBeUndefined();

      expect(result.everything).not.toContain(key);
    },
  );
});

describe("a failed migration leaves the env key working and says so", () => {
  it("a failed vault write connects nothing and changes no config", async () => {
    const key = "sk-fixture-openai-env-key-0002"; // secret-scan-ok: fixture
    process.env.OPENAI_API_KEY = key;
    writeConfig({ env: { vars: { OPENAI_API_KEY: key } } });
    const before = fs.readFileSync(configPath, "utf-8");
    const locked = async (): Promise<never> => {
      throw new Error("the vault is locked");
    };
    useVault({
      name: "locked-test-keyring",
      protection: "memory",
      getActiveKeyId: locked,
      wrapKey: locked,
      unwrapKey: locked,
    });

    const result = await migrate("openai");

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("providers_migrate_failed");
    expect(result.error?.message).toMatch(
      /OPENAI_API_KEY could not be stored in the vault, so it stays in the environment/,
    );
    // The vault's own account of why, as the operator would see it.
    expect(result.error?.message).toMatch(/Vault is locked/);
    expect(loopback.requests).toEqual([]);
    expect(authWrites.upserts).toEqual([]);
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    expect(process.env.OPENAI_API_KEY).toBe(key);
    expect(result.everything).not.toContain(key);
  });

  it("a failed connect takes back the vault item it created and changes no config", async () => {
    const key = "sk-fixture-openai-env-key-0003"; // secret-scan-ok: fixture
    process.env.OPENAI_API_KEY = key;
    writeConfig({ env: { vars: { OPENAI_API_KEY: key } } });
    const before = fs.readFileSync(configPath, "utf-8");
    authWrites.unavailable = true;

    const result = await migrate("openai");

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("providers_migrate_failed");
    expect(result.error?.message).toMatch(/openai could not be connected with the key from OPENAI_API_KEY/);
    expect(loopback.requests.map((request) => request.method)).toEqual(["providers.connect"]);
    expect(await migratedItem("openai")).toBeUndefined();
    expect(getProvider("openai")).toBeUndefined();
    expect(fs.readFileSync(configPath, "utf-8")).toBe(before);
    expect(result.everything).not.toContain(key);
  });

  it("a Bedrock key used in a region the card does not offer stays, and nothing reaches the vault", async () => {
    process.env.AWS_BEARER_TOKEN_BEDROCK = "ABSKfixture-bedrock-env-key-0002"; // secret-scan-ok: fixture
    process.env.AWS_REGION = "eu-west-1";

    const result = await migrate("amazon-bedrock");

    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/eu-west-1, which the Amazon Bedrock card does not offer/);
    expect(loopback.requests).toEqual([]);
    expect(await migratedItem("amazon-bedrock")).toBeUndefined();
  });
});
