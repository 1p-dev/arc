import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configRuntime = vi.hoisted(() => ({
  readConfigFileSnapshotForWrite: vi.fn(),
  writeConfigFile: vi.fn(),
}));

// The runtime module the credential migration now calls directly. Mocking the
// `player-one/plugin-sdk/config-runtime` subpath here would be an inert double: it is
// a different module id, and nothing in this graph imports it any more.
vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/config/io.js")>()),
  ...configRuntime,
}));

import {
  foldEndpointCredentialId,
  getFoldCredentialMigrationReport,
  initialiseFoldEndpointCredentials,
  resetFoldEndpointCredentialsForTests,
  resolveDefaultFoldEndpointCredential,
  resolveFoldEndpointCredential,
} from "../../runtime/src/knowledge/fold-endpoint-credentials.js";
import { resetFoldSourceCredentialStoreForTests } from "../../runtime/src/knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

/**
 * The identity and the precedence of a Fold ENDPOINT credential, pinned before
 * the module moves.
 *
 * The credential id is the vault's primary key for an endpoint's token, derived
 * from a digest of the endpoint URL. Two consequences follow and both are
 * silent when broken: an id that changes for the same endpoint re-imports the
 * same token as a NEW vault item on every boot, and an id that collides for two
 * endpoints hands one endpoint's token to another. So the id is pinned as a
 * shape and as a function of the NORMALISED url.
 *
 * Precedence is the other half: the process environment beats the config file
 * for one endpoint, and the resolver answers null rather than guessing when no
 * endpoint is configured at all. The neighbouring `fold-endpoint-credentials.test.ts`
 * pins the migration and the scrub; this file pins what it does not.
 */

describe("the endpoint credential id", () => {
  it("is a digest of the normalised URL, so one endpoint keeps one id", () => {
    const base = { source: "process-env" as const, sourceName: "FOLD_TOKEN" };
    const canonical = foldEndpointCredentialId({ url: "https://fold.example", ...base });

    expect(canonical).toMatch(/^endpoint:[0-9a-f]{16}:process-env:FOLD_TOKEN$/);
    // A trailing slash or stray whitespace is the same endpoint. A different id
    // here would import the same token again as a second vault item, every
    // boot, forever.
    for (const spelling of ["https://fold.example/", "https://fold.example///", "  https://fold.example  "]) {
      expect(foldEndpointCredentialId({ url: spelling, ...base }), spelling).toBe(canonical);
    }
    expect(foldEndpointCredentialId({ url: "https://other.example", ...base })).not.toBe(
      canonical,
    );
  });

  it("keeps the source and the source name in the id, so one endpoint's two origins stay apart", () => {
    // The same endpoint can have a token in the environment and a token in the
    // config; they are separate credentials with separate ids, and the
    // environment one wins at resolution time.
    const fromEnv = foldEndpointCredentialId({
      url: "https://fold.example",
      source: "process-env",
      sourceName: "FOLD_TOKEN",
    });
    const fromConfig = foldEndpointCredentialId({
      url: "https://fold.example",
      source: "config",
      sourceName: "fold.token",
    });

    expect(fromEnv).not.toBe(fromConfig);
    expect(fromEnv.split(":")[1]).toBe(fromConfig.split(":")[1]);
    expect(fromConfig.endsWith(":config:fold.token")).toBe(true);
  });

  it("sanitises the source name rather than letting it shape the id", () => {
    const id = foldEndpointCredentialId({
      url: "https://fold.example",
      source: "process-env",
      sourceName: "  weird/name with spaces:and*stars  ",
    });

    expect(id.split(":").slice(3).join(":")).toBe("weird-name-with-spaces-and-stars");

    const clipped = foldEndpointCredentialId({
      url: "https://fold.example",
      source: "process-env",
      sourceName: "n".repeat(200),
    });
    expect(clipped.split(":")[3]).toHaveLength(80);
  });
});

describe("resolution and the migration report", () => {
  let stateDir: string;
  let configPath: string;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_NAMES = [
    "PLAYER_ONE_STATE_DIR",
    "PLAYER_ONE_CONFIG_PATH",
    "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
    "FOLD_URL",
    "FOLD_TOKEN",
    "FOLD_ENDPOINTS",
  ] as const;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "player-one-fold-endpoint-identity-"));
    configPath = path.join(stateDir, "1p.json");
    for (const name of ENV_NAMES) savedEnv[name] = process.env[name];
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    delete process.env.FOLD_URL;
    delete process.env.FOLD_TOKEN;
    delete process.env.FOLD_ENDPOINTS;

    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "fold-endpoint-identity",
        keys: { "fold-endpoint-identity": Buffer.alloc(32, 53) },
        protection: "memory",
      }),
    });
    configRuntime.readConfigFileSnapshotForWrite.mockImplementation(async () => ({
      snapshot: { valid: true, config: JSON.parse(await readFile(configPath, "utf8")) },
      writeOptions: {},
    }));
    configRuntime.writeConfigFile.mockImplementation(
      async (config: Record<string, unknown>, options?: Record<string, unknown>) => {
        const next = structuredClone(config) as { fold?: Record<string, unknown> };
        const unsetPaths = options?.unsetPaths as string[][] | undefined;
        if (unsetPaths?.some((segments) => segments.join(".") === "fold.token")) {
          delete next.fold?.token;
        }
        await writeFile(configPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      },
    );
  });

  afterEach(async () => {
    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    for (const name of ENV_NAMES) {
      if (savedEnv[name] === undefined) delete process.env[name];
      else process.env[name] = savedEnv[name];
    }
    configRuntime.readConfigFileSnapshotForWrite.mockReset();
    configRuntime.writeConfigFile.mockReset();
    await rm(stateDir, { recursive: true, force: true });
  });

  async function writeConfig(fold: Record<string, unknown>): Promise<void> {
    await writeFile(configPath, `${JSON.stringify({ fold }, null, 2)}\n`, "utf8");
  }

  it("answers null when no endpoint is configured anywhere", async () => {
    await writeConfig({});

    expect(await resolveDefaultFoldEndpointCredential()).toBeNull();
  });

  it("answers null for a configured endpoint with no token to resolve", async () => {
    await writeConfig({ url: "https://fold.example.test" });

    expect(await resolveDefaultFoldEndpointCredential()).toBeNull();
  });

  it("prefers the environment token over the config token for the same endpoint", async () => {
    await writeConfig({ url: "https://fold.example.test", token: "config-token" }); // secret-scan-ok
    process.env.FOLD_TOKEN = "env-token"; // secret-scan-ok

    const resolved = await resolveDefaultFoldEndpointCredential();

    expect(resolved?.token).toBe("env-token");
    expect(resolved?.url).toBe("https://fold.example.test");
    expect(resolved?.tokenVar).toBe("FOLD_TOKEN");
    expect(resolved?.credentialId).toBe(
      foldEndpointCredentialId({
        url: "https://fold.example.test",
        source: "process-env",
        sourceName: "FOLD_TOKEN",
      }),
    );
  });

  it("normalises the endpoint URL before answering, so a trailing slash resolves the same credential", async () => {
    await writeConfig({ url: "https://fold.example.test/", token: "config-token" }); // secret-scan-ok

    const resolved = await resolveDefaultFoldEndpointCredential();

    expect(resolved?.url).toBe("https://fold.example.test");
    // The same endpoint asked for by either spelling is one cache entry, not two.
    const again = await resolveFoldEndpointCredential({
      url: "https://fold.example.test///",
      tokenVar: "FOLD_TOKEN",
    });
    expect(again?.credentialId).toBe(resolved?.credentialId);
  });

  it("resolves an extra endpoint declared in FOLD_ENDPOINTS", async () => {
    await writeConfig({});
    process.env.FOLD_ENDPOINTS = JSON.stringify([
      { url: "https://extra.example.test/", tokenVar: "EXTRA_FOLD_TOKEN", label: "extra" },
    ]);
    process.env.EXTRA_FOLD_TOKEN = "extra-token"; // secret-scan-ok
    try {
      await initialiseFoldEndpointCredentials();

      const resolved = await resolveFoldEndpointCredential({
        url: "https://extra.example.test",
        tokenVar: "EXTRA_FOLD_TOKEN",
      });

      expect(resolved?.token).toBe("extra-token");
      expect(resolved?.label).toBe("extra");
    } finally {
      delete process.env.EXTRA_FOLD_TOKEN;
    }
  });

  it("ignores a malformed or incomplete FOLD_ENDPOINTS rather than failing the boot", async () => {
    await writeConfig({ url: "https://fold.example.test", token: "config-token" }); // secret-scan-ok
    for (const raw of [
      "not json at all",
      JSON.stringify({ url: "https://x", tokenVar: "T" }),
      JSON.stringify([{ url: "https://x" }, { tokenVar: "T" }, "string", null]),
    ]) {
      resetFoldEndpointCredentialsForTests();
      process.env.FOLD_ENDPOINTS = raw;

      // The default endpoint still resolves, which is what "ignored" has to
      // mean: a bad extra endpoint must not take the working one with it.
      await expect(resolveDefaultFoldEndpointCredential(), raw).resolves.toMatchObject({
        url: "https://fold.example.test",
      });
    }
  });

  it("hands out a copy of the migration report, not the live one", async () => {
    expect(getFoldCredentialMigrationReport()).toBeNull();

    await writeConfig({ url: "https://fold.example.test", token: "config-token" }); // secret-scan-ok
    await initialiseFoldEndpointCredentials();

    const first = getFoldCredentialMigrationReport();
    expect(first).not.toBeNull();
    first!.imported = 9_999;
    first!.externallyManagedNames.push("TAMPERED");

    expect(getFoldCredentialMigrationReport()?.imported).not.toBe(9_999);
    expect(getFoldCredentialMigrationReport()?.externallyManagedNames).not.toContain("TAMPERED");
  });
});
