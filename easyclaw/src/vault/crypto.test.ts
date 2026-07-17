import { describe, expect, it } from "vitest";
import { decryptVaultRecord, encryptVaultRecord } from "./crypto.js";
import { StaticVaultKeyProvider } from "./key-provider.js";

const provider = new StaticVaultKeyProvider({
  activeKeyId: "test-key",
  keys: { "test-key": Buffer.alloc(32, 17) },
  protection: "memory",
});

describe("vault record encryption", () => {
  it("round-trips arbitrary binary material", async () => {
    const plaintext = Buffer.from([0, 1, 2, 3, 255, 0, 10]);
    const encrypted = await encryptVaultRecord({
      context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 1 },
      plaintext,
      keyProvider: provider,
    });

    await expect(
      decryptVaultRecord({
        context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 1 },
        encrypted,
        keyProvider: provider,
      }),
    ).resolves.toEqual(plaintext);
  });

  it("uses a fresh data key and nonce for each encryption", async () => {
    const input = {
      context: { vaultId: "vault-a", recordType: "item" as const, recordId: "item-a", version: 1 },
      plaintext: Buffer.from("same value"),
      keyProvider: provider,
    };

    const first = await encryptVaultRecord(input);
    const second = await encryptVaultRecord(input);

    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
    expect(first.wrappedKey.data.equals(second.wrappedKey.data)).toBe(false);
  });

  it("rejects tampered ciphertext", async () => {
    const encrypted = await encryptVaultRecord({
      context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 1 },
      plaintext: Buffer.from("private"),
      keyProvider: provider,
    });
    encrypted.ciphertext[0] ^= 1;

    await expect(
      decryptVaultRecord({
        context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 1 },
        encrypted,
        keyProvider: provider,
      }),
    ).rejects.toThrow(/authenticate/i);
  });

  it("rejects moving a record to another item or version", async () => {
    const encrypted = await encryptVaultRecord({
      context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 1 },
      plaintext: Buffer.from("private"),
      keyProvider: provider,
    });

    await expect(
      decryptVaultRecord({
        context: { vaultId: "vault-a", recordType: "item", recordId: "item-b", version: 1 },
        encrypted,
        keyProvider: provider,
      }),
    ).rejects.toThrow(/authenticate/i);
    await expect(
      decryptVaultRecord({
        context: { vaultId: "vault-a", recordType: "item", recordId: "item-a", version: 2 },
        encrypted,
        keyProvider: provider,
      }),
    ).rejects.toThrow(/authenticate/i);
  });
});
