import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { closeVaultRuntimeForTests, getVaultService, setVaultRuntimeOptionsForTests } from "../../vault/runtime.js";
import { closePhoneLinesStore, setPhoneLinesDbPathForTests } from "./line-store.js";
import {
  clearOwnerPin,
  getOwnerPinMetadata,
  mintPhoneLineSecret,
  OWNER_PIN_ITEM_ALIAS,
  parseVaultCommandRef,
  phoneLineIntegrationContext,
  readOwnerPin,
  readPhoneLineSecret,
  resolveVaultRefsInHeaders,
  setOwnerPin,
  vaultCommandRef,
} from "./secrets.js";

let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "phone-line-secrets-"));
  setPhoneLinesDbPathForTests(path.join(root, "phone-lines.db"));
  setVaultRuntimeOptionsForTests({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "phone-line-test-key",
      keys: { "phone-line-test-key": Buffer.alloc(32, 41) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  closeVaultRuntimeForTests();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("phone line secrets in the vault", () => {
  it("mints a value into an agent-owned item and returns references only", async () => {
    const minted = await mintPhoneLineSecret({
      lineId: "line_1",
      agentId: "main",
      projectId: "project-1",
      role: "key",
      value: "ek_the-real-token-value-0123456789",
      title: "Phone line line_1: line key",
      description: "test",
    });
    expect(minted.ref).toEqual({ source: "vault", provider: "player-one", id: expect.any(String) });
    expect(minted.commandRef).toBe(`vault:{${minted.ref.id}}`);
    expect(minted.name).toBe("phone-line-line_1-key");
    expect(JSON.stringify(minted)).not.toContain("the-real-token");

    const service = await getVaultService();
    const item = await service.getManagedItem(
      { principalType: "operator", principalId: "test", consumer: "test", purpose: "test", operator: true },
      minted.ref.id,
    );
    expect(item.creator).toMatchObject({ principalType: "agent", principalId: "main", projectId: "project-1" });
    expect(item.metadata.tags).toEqual(expect.arrayContaining(["phone-line", "line_1", "key", "agent-import"]));
    expect(JSON.stringify(item)).not.toContain("the-real-token");
  });

  it("lets the runtime read the value back at use time through the line's own integration principal only", async () => {
    const minted = await mintPhoneLineSecret({
      lineId: "line_1",
      agentId: "main",
      projectId: "project-1",
      role: "webhook-secret",
      value: "whsec-value",
      title: "t",
      description: "d",
    });
    expect(await readPhoneLineSecret("line_1", minted.ref.id)).toBe("whsec-value");
    // Another line's principal has no grant: the read fails closed.
    expect(await readPhoneLineSecret("line_other", minted.ref.id)).toBeUndefined();
    expect(await readPhoneLineSecret("line_1", "item-missing")).toBeUndefined();
    expect(await readPhoneLineSecret("line_1", undefined)).toBeUndefined();
    expect(phoneLineIntegrationContext("line_1")).toMatchObject({
      principalType: "integration",
      principalId: "phone-line:line_1",
    });
  });

  it("resolves vault references in control headers at use time and drops what it may not read", async () => {
    const minted = await mintPhoneLineSecret({
      lineId: "line_1",
      agentId: "main",
      projectId: "project-1",
      role: "key",
      value: "bearer-value",
      title: "t",
      description: "d",
    });
    const headers = await resolveVaultRefsInHeaders("line_1", {
      authorization: `Bearer ${minted.commandRef}`.replace(`Bearer ${minted.commandRef}`, minted.commandRef),
      "x-plain": "kept",
      "x-unknown": "vault:{item-that-does-not-exist}",
    });
    expect(headers).toEqual({ authorization: "bearer-value", "x-plain": "kept" });
    expect(await resolveVaultRefsInHeaders("line_1", undefined)).toEqual({});
  });

  it("reads command references strictly", () => {
    expect(parseVaultCommandRef("vault:{abc-123}")).toBe("abc-123");
    expect(parseVaultCommandRef(" vault:{abc} ")).toBe("abc");
    expect(parseVaultCommandRef("Bearer vault:{abc}")).toBeUndefined();
    expect(parseVaultCommandRef("vault:{}")).toBeUndefined();
    expect(parseVaultCommandRef(42)).toBeUndefined();
    expect(vaultCommandRef({ source: "vault", provider: "player-one", id: "x" })).toBe("vault:{x}");
  });
});

describe("telephony owner PIN in the vault", () => {
  it("stores an operator-managed password item with no agent grants, keeps item id on rotation, and clears cleanly", async () => {
    expect(await readOwnerPin()).toBeUndefined();
    expect(await getOwnerPinMetadata()).toEqual({ set: false });

    const created = await setOwnerPin("482910", 1_700_000_000_000);
    expect(created.updatedAt).toBe(1_700_000_000_000);
    expect(await readOwnerPin()).toBe("482910");
    expect(await getOwnerPinMetadata()).toEqual({ set: true, updatedAt: 1_700_000_000_000 });

    const service = await getVaultService();
    const item = await service.getManagedItem(
      { principalType: "operator", principalId: "test", consumer: "test", purpose: "test", operator: true },
      created.itemId,
    );
    expect(item.metadata.kind).toBe("password");
    expect(item.accessMode).toBe("operator-managed");
    expect(item.creator.principalType).toBe("operator");
    expect(item.metadata.aliases).toContain(OWNER_PIN_ITEM_ALIAS);
    expect(JSON.stringify(item)).not.toContain("482910");

    // No agent may discover, read or use the PIN item.
    await expect(
      service.getItem(
        {
          principalType: "agent",
          principalId: "main",
          agentId: "main",
          projectId: "project-1",
          consumer: "test",
          purpose: "test",
          operator: false,
          sandboxed: false,
          passthrough: false,
        },
        { itemId: created.itemId, mode: "read" },
      ),
    ).rejects.toThrow();

    // Rotation keeps the exact same item id.
    const rotated = await setOwnerPin("739104", 1_700_000_005_000);
    expect(rotated.itemId).toBe(created.itemId);
    expect(await readOwnerPin()).toBe("739104");
    expect(await getOwnerPinMetadata()).toEqual({ set: true, updatedAt: 1_700_000_005_000 });

    // Clear removes the item and makes readOwnerPin return undefined.
    expect(await clearOwnerPin()).toEqual({ cleared: true });
    expect(await readOwnerPin()).toBeUndefined();
    expect(await getOwnerPinMetadata()).toEqual({ set: false });
  });

  it("does not orphan or duplicate the Vault PIN item on transient replace/delete errors (P3-4)", async () => {
    const created = await setOwnerPin("482910", 1_700_000_000_000);
    const service = await getVaultService();
    const createSpy = vi.spyOn(service, "createItem");
    const replaceSpy = vi.spyOn(service, "replaceItem").mockRejectedValueOnce(new Error("SQLITE_BUSY"));

    await expect(setOwnerPin("739104", 1_700_000_001_000)).rejects.toThrow("SQLITE_BUSY");
    expect(createSpy).not.toHaveBeenCalled();
    expect(await readOwnerPin()).toBe("482910");
    replaceSpy.mockRestore();
    createSpy.mockRestore();

    const deleteSpy = vi.spyOn(service, "deleteItem").mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    await expect(clearOwnerPin()).rejects.toThrow("SQLITE_BUSY");
    // Setting stays intact so the Vault item is not orphaned.
    expect(await getOwnerPinMetadata()).toEqual({ set: true, updatedAt: 1_700_000_000_000 });
    expect(await readOwnerPin()).toBe("482910");
    deleteSpy.mockRestore();

    expect(await clearOwnerPin()).toEqual({ cleared: true });
    expect(await getOwnerPinMetadata()).toEqual({ set: false });
  });
});
