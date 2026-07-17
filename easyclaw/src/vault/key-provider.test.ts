import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  StaticVaultKeyProvider,
  loadVaultKeyProviderFromEnvironment,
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

    const provider = loadVaultKeyProviderFromEnvironment({
      OPENCLAW_VAULT_KEY_FILE: keyPath,
    }) as VaultKeyProvider;

    expect(provider).toBeInstanceOf(StaticVaultKeyProvider);
    expect(provider.protection).toBe("mounted-file");
  });

  it("rejects mounted key files readable by other users", () => {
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

    expect(() => loadVaultKeyProviderFromEnvironment({ OPENCLAW_VAULT_KEY_FILE: keyPath })).toThrow(
      /permissions/i,
    );
  });

  it("initializes an owner-only key ring only when explicitly enabled", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-keyring-init-"));
    tempRoots.push(root);
    const keyPath = path.join(root, "keys", "vault-key.json");

    const provider = loadVaultKeyProviderFromEnvironment({
      OPENCLAW_VAULT_KEY_FILE: keyPath,
      OPENCLAW_VAULT_AUTO_INIT: "1",
    }) as VaultKeyProvider;

    expect(provider.protection).toBe("mounted-file");
    expect(fs.existsSync(keyPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(keyPath).mode & 0o777).toBe(0o600);
    }
  });

  it("requires an explicit development override for raw environment key material", () => {
    const encoded = key(6).toString("base64url");
    expect(loadVaultKeyProviderFromEnvironment({ OPENCLAW_VAULT_KEY: encoded })).toBeUndefined();
    expect(
      loadVaultKeyProviderFromEnvironment({
        OPENCLAW_VAULT_KEY: encoded,
        OPENCLAW_VAULT_ALLOW_ENV_KEY: "1",
      })?.protection,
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

  it("returns undefined instead of inventing a colocated key", () => {
    expect(loadVaultKeyProviderFromEnvironment({})).toBeUndefined();
  });
});
