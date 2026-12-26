import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  initialiseFoldEndpointCredentials,
  resetFoldEndpointCredentialsForTests,
  resolveDefaultFoldEndpointCredential,
} from "../../runtime/src/knowledge/fold-endpoint-credentials.js";
import {
  readFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
} from "../../runtime/src/knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

describe("Fold endpoint credential migration", () => {
  let stateDir: string;
  let configPath: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "player-one-fold-endpoint-vault-"));
    configPath = path.join(stateDir, "1p.json");
    await mkdir(stateDir, { recursive: true });
    for (const name of [
      "PLAYER_ONE_STATE_DIR",
      "PLAYER_ONE_CONFIG_PATH",
      "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
      "FOLD_URL",
      "FOLD_TOKEN",
      "FOLD_ENDPOINTS",
    ]) {
      savedEnv[name] = process.env[name];
    }
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
    process.env.FOLD_URL = "https://fold.example.test";
    process.env.FOLD_TOKEN = "process-fold-token"; // secret-scan-ok
    delete process.env.FOLD_ENDPOINTS;

    resetFoldEndpointCredentialsForTests();
    resetFoldSourceCredentialStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "fold-endpoint-test",
        keys: { "fold-endpoint-test": Buffer.alloc(32, 41) },
        protection: "memory",
      }),
    });
    await writeFile(
      configPath,
      `${JSON.stringify({
        fold: {
          url: "https://fold.example.test",
          token: "config-fold-token", // secret-scan-ok
        },
      }, null, 2)}\n`,
      "utf8",
    );
    await writeFile(
      path.join(stateDir, ".env"),
      "FOLD_TOKEN=process-fold-token\nUNRELATED=keep\n", // secret-scan-ok
      "utf8",
    );

    configRuntime.readConfigFileSnapshotForWrite.mockImplementation(async () => ({
      snapshot: {
        valid: true,
        config: JSON.parse(await readFile(configPath, "utf8")),
      },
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
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    configRuntime.readConfigFileSnapshotForWrite.mockReset();
    configRuntime.writeConfigFile.mockReset();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("preserves colliding ENV and config tokens, then resolves from vault after scrub", async () => {
    const report = await initialiseFoldEndpointCredentials();
    expect(report).toEqual({
      imported: 2,
      alreadyImported: 0,
      rotated: 0,
      configValuesRemoved: 1,
      dotenvValuesRemoved: 1,
      externallyManagedNames: ["FOLD_TOKEN"],
    });

    const processId = foldEndpointCredentialId({
      url: "https://fold.example.test",
      source: "process-env",
      sourceName: "FOLD_TOKEN",
    });
    const configId = foldEndpointCredentialId({
      url: "https://fold.example.test",
      source: "config",
      sourceName: "fold.token",
    });
    await expect(readFoldSourceCredential(processId)).resolves.toBe("process-fold-token");
    await expect(readFoldSourceCredential(configId)).resolves.toBe("config-fold-token");
    expect(JSON.parse(await readFile(configPath, "utf8")).fold.token).toBeUndefined();
    await expect(readFile(path.join(stateDir, ".env"), "utf8")).resolves.toBe(
      "UNRELATED=keep\n",
    );

    delete process.env.FOLD_TOKEN;
    resetFoldEndpointCredentialsForTests();
    await expect(initialiseFoldEndpointCredentials()).resolves.toEqual({
      imported: 0,
      alreadyImported: 0,
      rotated: 0,
      configValuesRemoved: 0,
      dotenvValuesRemoved: 0,
      externallyManagedNames: [],
    });
    const resolved = await resolveDefaultFoldEndpointCredential();
    expect(resolved).toMatchObject({
      credentialId: processId,
      token: "process-fold-token", // secret-scan-ok
    });
  });

  it("keeps the other lines' bytes when the .env is not UTF-8", async () => {
    const envPath = path.join(stateDir, ".env");
    const kept = Buffer.from("NAME=caf\u00e9\n", "latin1");
    const tokenLine = Buffer.from(`FOLD_TOKEN=${process.env.FOLD_TOKEN}\n`); // secret-scan-ok
    await writeFile(envPath, Buffer.concat([tokenLine, kept]));

    await expect(initialiseFoldEndpointCredentials()).resolves.toMatchObject({ dotenvValuesRemoved: 1 });

    expect((await readFile(envPath)).equals(kept)).toBe(true);
  });

  it("skips warm-boot reconciliation and applies a changed token on first use", async () => {
    await initialiseFoldEndpointCredentials();
    const processId = foldEndpointCredentialId({
      url: "https://fold.example.test",
      source: "process-env",
      sourceName: "FOLD_TOKEN",
    });

    process.env.FOLD_TOKEN = "rotated-process-fold-token"; // secret-scan-ok
    resetFoldEndpointCredentialsForTests();
    await expect(initialiseFoldEndpointCredentials()).resolves.toEqual({
      imported: 0,
      alreadyImported: 0,
      rotated: 0,
      configValuesRemoved: 0,
      dotenvValuesRemoved: 0,
      externallyManagedNames: [],
    });
    await expect(readFoldSourceCredential(processId)).resolves.toBe("process-fold-token");

    await expect(resolveDefaultFoldEndpointCredential()).resolves.toMatchObject({
      credentialId: processId,
      token: "rotated-process-fold-token", // secret-scan-ok
    });
    await expect(readFoldSourceCredential(processId)).resolves.toBe(
      "rotated-process-fold-token", // secret-scan-ok
    );
  });
});
