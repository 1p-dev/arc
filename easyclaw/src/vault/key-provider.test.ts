import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  StaticVaultKeyProvider,
  auditVaultKeyRingPermissions,
  loadVaultKeyProviderFromEnvironment,
  resolveDefaultVaultKeyRingPath,
  type VaultKeyProvider,
} from "./key-provider.js";

const key = (fill: number): Buffer => Buffer.alloc(32, fill);

describe("vault key providers", () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    for (const root of tempRoots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("wraps and unwraps data keys with authenticated context", async () => {
    const provider = new StaticVaultKeyProvider({
      activeKeyId: "key-1",
      keys: { "key-1": key(7) },
      protection: "memory",
    });
    const plaintext = key(3);

    const wrapped = await provider.wrapKey(plaintext, "vault-a/item-a/1");

    await expect(provider.unwrapKey(wrapped, "vault-a/item-a/1")).resolves.toEqual(plaintext);
    await expect(provider.unwrapKey(wrapped, "vault-a/item-b/1")).rejects.toThrow(/authenticate/i);
  });

  it("keeps previous wrapping keys available during rotation", async () => {
    const original = new StaticVaultKeyProvider({
      activeKeyId: "key-1",
      keys: { "key-1": key(1) },
      protection: "memory",
    });
    const wrapped = await original.wrapKey(key(9), "context");
    const rotated = new StaticVaultKeyProvider({
      activeKeyId: "key-2",
      keys: { "key-1": key(1), "key-2": key(2) },
      protection: "memory",
    });

    await expect(rotated.unwrapKey(wrapped, "context")).resolves.toEqual(key(9));
    expect(await rotated.getActiveKeyId()).toBe("key-2");
  });

  it("allows a mounted ring to bridge wrappers created by the explicit environment provider", async () => {
    const original = new StaticVaultKeyProvider({
      activeKeyId: "shared-1",
      keys: { "shared-1": key(1) },
      protection: "environment",
      name: "environment-key-ring",
    });
    const wrapped = await original.wrapKey(key(9), "context");
    const mounted = new StaticVaultKeyProvider({
      activeKeyId: "shared-1",
      keys: { "shared-1": key(1) },
      protection: "mounted-file",
      name: "mounted-key-ring",
      acceptedProviderNames: ["environment-key-ring"],
    });

    await expect(mounted.unwrapKey(wrapped, "context")).resolves.toEqual(key(9));
  });

  it("loads a versioned mounted key ring without placing the key in state", () => {
    if (process.platform === "win32") {
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-"));
    tempRoots.push(root);
    const keyPath = path.join(root, "vault-key.json");
    fs.writeFileSync(
      keyPath,
      JSON.stringify({
        version: 1,
        activeKeyId: "mounted-1",
        keys: { "mounted-1": key(4).toString("base64url") },
      }),
      { mode: 0o600 },
    );

    const provider = loadVaultKeyProviderFromEnvironment(
      { OPENCLAW_VAULT_KEY_FILE: keyPath },
      { stateDir: root, vaultDbPath: path.join(root, "vault.db") },
    ) as VaultKeyProvider;

    expect(provider).toBeInstanceOf(StaticVaultKeyProvider);
    expect(provider.protection).toBe("mounted-file");
  });

  it("loads a group-readable mounted key file anyway (permission problems log, never refuse)", () => {
    if (process.platform === "win32") {
      return;
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-mode-"));
    tempRoots.push(root);
    const keyPath = path.join(root, "vault-key.json");
    fs.writeFileSync(
      keyPath,
      JSON.stringify({
        version: 1,
        activeKeyId: "mounted-1",
        keys: { "mounted-1": key(4).toString("base64url") },
      }),
      { mode: 0o644 },
    );

    // Loose permissions load anyway, and say so at ERROR level.
    const provider = loadVaultKeyProviderFromEnvironment({ OPENCLAW_VAULT_KEY_FILE: keyPath });
    expect(provider).toBeTruthy();
  });

  it("names the file, its mode and the remedy for every permission problem, and stays silent when clean", () => {
    // The audit is the seam the ERROR lines come from; the messages must carry
    // the path, the observed state and the exact commands — including the ACL
    // case a bare chmod reader would miss.
    const facts = {
      filePath: "/data/state/vault-keys/keyring.json",
      parentPath: "/data/state/vault-keys",
      processUid: 1000,
    };

    const groupReadable = auditVaultKeyRingPermissions({
      ...facts,
      fileMode: 0o100640,
      fileUid: 1000,
      parentMode: 0o040700,
    });
    expect(groupReadable).toHaveLength(1);
    expect(groupReadable[0]).toContain(facts.filePath);
    expect(groupReadable[0]).toContain("0640");
    expect(groupReadable[0]).toContain(`chmod 600 ${facts.filePath}`);
    expect(groupReadable[0]).toContain(`setfacl -b ${facts.filePath}`);
    expect(groupReadable[0]).toContain("loaded anyway");

    const wrongOwner = auditVaultKeyRingPermissions({
      ...facts,
      fileMode: 0o100600,
      fileUid: 0,
      parentMode: 0o040700,
    });
    expect(wrongOwner).toHaveLength(1);
    expect(wrongOwner[0]).toContain("uid 0");
    expect(wrongOwner[0]).toContain(`chown 1000 ${facts.filePath}`);

    const writableParent = auditVaultKeyRingPermissions({
      ...facts,
      fileMode: 0o100600,
      fileUid: 1000,
      parentMode: 0o040775,
    });
    expect(writableParent).toHaveLength(1);
    expect(writableParent[0]).toContain(facts.parentPath);
    expect(writableParent[0]).toContain(`chmod 700 ${facts.parentPath}`);

    const clean = auditVaultKeyRingPermissions({
      ...facts,
      fileMode: 0o100600,
      fileUid: 1000,
      parentMode: 0o040700,
    });
    expect(clean).toEqual([]);
  });

  it("initializes an explicit owner-only key ring by default for a new vault", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-init-"));
    tempRoots.push(root);
    const keyPath = path.join(root, "keys", "vault-key.json");

    const provider = loadVaultKeyProviderFromEnvironment({
      OPENCLAW_VAULT_KEY_FILE: keyPath,
    }) as VaultKeyProvider;

    expect(provider.protection).toBe("mounted-file");
    expect(fs.existsSync(keyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    }
  });

  it("requires an explicit development override for raw environment key material", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-env-"));
    tempRoots.push(root);
    const encoded = key(6).toString("base64url");
    const options = { stateDir: root, vaultDbPath: path.join(root, "vault.db") };
    expect(
      loadVaultKeyProviderFromEnvironment(
        { OPENCLAW_VAULT_KEY: encoded, OPENCLAW_VAULT_AUTO_INIT: "0" },
        options,
      ),
    ).toBeUndefined();
    expect(
      loadVaultKeyProviderFromEnvironment(
        {
          OPENCLAW_VAULT_KEY: encoded,
          OPENCLAW_VAULT_ALLOW_ENV_KEY: "1",
        },
        options,
      )?.protection,
    ).toBe("environment");
  });

  it("rejects symlinked mounted key files", () => {
    if (process.platform === "win32") return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-link-"));
    tempRoots.push(root);
    const target = path.join(root, "target.json");
    const keyPath = path.join(root, "vault-key.json");
    fs.writeFileSync(
      target,
      JSON.stringify({
        version: 1,
        activeKeyId: "mounted-1",
        keys: { "mounted-1": key(4).toString("base64url") },
      }),
      { mode: 0o600 },
    );
    fs.symlinkSync(target, keyPath);

    expect(() =>
      loadVaultKeyProviderFromEnvironment({ OPENCLAW_VAULT_KEY_FILE: keyPath }),
    ).toThrow();
  });

  it("auto-initializes a durable default key ring without environment configuration", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-default-"));
    tempRoots.push(root);
    const keyPath = resolveDefaultVaultKeyRingPath(root);

    const provider = loadVaultKeyProviderFromEnvironment(
      {},
      { stateDir: root, vaultDbPath: path.join(root, "vault.db") },
    );

    expect(provider?.protection).toBe("mounted-file");
    expect(fs.existsSync(keyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(keyPath)).mode & 0o777).toBe(0o700);
    }
  });

  it("does not invent a replacement key when an existing vault loses its key ring", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-missing-"));
    tempRoots.push(root);
    const dbPath = path.join(root, "vault.db");
    fs.writeFileSync(dbPath, "existing-vault");

    expect(
      loadVaultKeyProviderFromEnvironment({}, { stateDir: root, vaultDbPath: dbPath }),
    ).toBeUndefined();
    expect(fs.existsSync(resolveDefaultVaultKeyRingPath(root))).toBe(false);
  });

  it("allows unattended local key creation to be disabled explicitly", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-disabled-"));
    tempRoots.push(root);

    expect(
      loadVaultKeyProviderFromEnvironment(
        { OPENCLAW_VAULT_AUTO_INIT: "0" },
        { stateDir: root, vaultDbPath: path.join(root, "vault.db") },
      ),
    ).toBeUndefined();
    expect(fs.existsSync(resolveDefaultVaultKeyRingPath(root))).toBe(false);
  });
});
