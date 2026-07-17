import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  deleteFoldSourceCredential,
  hasFoldSourceCredential,
  listFoldSourceCredentialIds,
  readFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
  setFoldSourceCredential,
} from "../../plugin/src/fold-source-credentials.js";
import { setStateDir } from "../../plugin/src/openclaw-paths.js";
import { StaticVaultKeyProvider } from "../../easyclaw/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  setVaultRuntimeOptionsForTests,
} from "../../easyclaw/src/vault/runtime.js";

describe("Fold source credentials", () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(path.join(os.tmpdir(), "easy-fold-source-credentials-"));
    setStateDir(stateDir);
    resetFoldSourceCredentialStoreForTests();
    setVaultRuntimeOptionsForTests({
      dbPath: path.join(stateDir, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "fold-test",
        keys: { "fold-test": Buffer.alloc(32, 17) },
        protection: "memory",
      }),
    });
  });

  afterEach(async () => {
    resetFoldSourceCredentialStoreForTests();
    closeVaultRuntimeForTests();
    await rm(stateDir, { recursive: true, force: true });
  });

  it("stores credentials in the encrypted vault and never exposes them as metadata", async () => {
    expect(await hasFoldSourceCredential("manual-fold:one")).toBe(false);

    await setFoldSourceCredential("manual-fold:one", "fold-secret-one");

    expect(await hasFoldSourceCredential("manual-fold:one")).toBe(true);
    expect(await readFoldSourceCredential("manual-fold:one")).toBe("fold-secret-one");
    await expect(
      readFile(path.join(stateDir, "credentials", "fold-sources.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect((await readFile(path.join(stateDir, "vault.db"))).includes(Buffer.from("fold-secret-one"))).toBe(false);

    expect(await deleteFoldSourceCredential("manual-fold:one")).toBe(true);
    expect(await readFoldSourceCredential("manual-fold:one")).toBeNull();
    expect(await deleteFoldSourceCredential("manual-fold:one")).toBe(false);
  });

  it("imports and removes the legacy plaintext file after verification", async () => {
    const legacyPath = path.join(stateDir, "credentials", "fold-sources.json");
    await mkdir(path.dirname(legacyPath), { recursive: true });
    await writeFile(
      legacyPath,
      `${JSON.stringify({ version: 1, credentials: { "manual-fold:legacy": "legacy-fold-secret" } })}\n`,
      { mode: 0o600 },
    );

    expect(await readFoldSourceCredential("manual-fold:legacy")).toBe("legacy-fold-secret");
    await expect(readFile(legacyPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("serialises concurrent updates without dropping either source", async () => {
    await Promise.all([
      setFoldSourceCredential("manual-fold:one", "secret-one"),
      setFoldSourceCredential("manual-fold:two", "secret-two"),
    ]);

    expect(await readFoldSourceCredential("manual-fold:one")).toBe("secret-one");
    expect(await readFoldSourceCredential("manual-fold:two")).toBe("secret-two");
    expect(
      await listFoldSourceCredentialIds([
        "manual-fold:missing",
        "manual-fold:two",
        "manual-fold:one",
      ]),
    ).toEqual(new Set(["manual-fold:two", "manual-fold:one"]));
  });
});
