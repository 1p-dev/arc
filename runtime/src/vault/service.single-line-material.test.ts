/**
 * T-1211: Single-line Vault secrets (api-key, password, single-line secret-text)
 * strip trailing CR/LF at the VaultService write boundary and refuse embedded
 * line breaks or newline-only payloads, while multi-line kinds (private-key,
 * certificate, secure-note, oauth-bundle, credential-bundle) and multi-line
 * secret-text stay byte-exact.
 *
 * All values below are synthetic test strings, never real credential shapes.
 */
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { invalidateSandboxCache } from "../agents/sandbox/sandboxed-agents.js";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemKind } from "./types.js";
import { saveAgentImportedVaultCredential, saveUserPromptVaultCredential } from "./user-prompt-vault.js";

const SYNTHETIC_TOKEN_43 = "synthetic-api-token-43-bytes-0123456789abcd"; // secret-scan-ok
const SYNTHETIC_PASSWORD = "synthetic-password-value-001"; // secret-scan-ok
const SYNTHETIC_SECRET_LINE = "synthetic-single-line-secret-text"; // secret-scan-ok

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "vault-capture",
  purpose: "test single-line secret normalization",
  operator: true,
};

const testConfig = {
  agents: {
    list: [
      { id: "main", name: "Alice", default: true },
      { id: "worker-a", name: "Ada" },
    ],
  },
};

let root: string;
let store: VaultStore;
let service: VaultService;
let previousConfigPath: string | undefined;
let previousStateDir: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "vault-single-line-material-"));
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(root, "1p.json");
  process.env.PLAYER_ONE_STATE_DIR = root;
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(testConfig));
  invalidateSandboxCache();
  store = new VaultStore({
    dbPath: path.join(root, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "test-v1",
      keys: { "test-v1": Buffer.alloc(32, 7) },
      protection: "memory",
    }),
  });
  service = new VaultService({ store });
  await service.initialize();
});

afterEach(async () => {
  store.close();
  invalidateSandboxCache();
  if (previousConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  }
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

async function readStoredMaterial(itemId: string): Promise<Buffer> {
  return await store.getMaterial(itemId);
}

describe("vault single-line secret normalization at the write boundary", () => {
  it("strips trailing LF, CRLF, CR and repeated trailing line breaks on api-key, password and single-line secret-text", async () => {
    const cases: Array<{ kind: VaultItemKind; raw: string; expected: string }> = [
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\n`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r\n`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "api-key", raw: `${SYNTHETIC_TOKEN_43}\r\n\n`, expected: SYNTHETIC_TOKEN_43 },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\n`, expected: SYNTHETIC_PASSWORD },
      { kind: "password", raw: `${SYNTHETIC_PASSWORD}\r\n`, expected: SYNTHETIC_PASSWORD },
      // Trailing spaces in passwords are kept; only CR/LF is stripped.
      { kind: "password", raw: `${SYNTHETIC_PASSWORD} \n`, expected: `${SYNTHETIC_PASSWORD} ` },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\n`, expected: SYNTHETIC_SECRET_LINE },
      { kind: "secret-text", raw: `${SYNTHETIC_SECRET_LINE}\r\n`, expected: SYNTHETIC_SECRET_LINE },
    ];

    for (const [index, entry] of cases.entries()) {
      const created = await service.createItem(operator, {
        metadata: { kind: entry.kind, title: `item-${index}`, tags: [], aliases: [] },
        material: Buffer.from(entry.raw, "utf8"),
      });
      expect((await readStoredMaterial(created.id)).toString("utf8")).toBe(entry.expected);

      // Rotating via replaceItem applies the exact same normalization.
      const rotated = await service.replaceItem(operator, created.id, {
        metadata: created.metadata,
        material: Buffer.from(`${entry.expected}-v2\r\n`, "utf8"),
      });
      expect((await readStoredMaterial(rotated.id)).toString("utf8")).toBe(`${entry.expected}-v2`);
    }
  });

  it("refuses embedded or leading CR/LF on api-key and password without leaking secret bytes", async () => {
    const badInputs: Array<{ kind: "api-key" | "password"; raw: string }> = [
      { kind: "api-key", raw: "synthetic-first-line\nsynthetic-second-line" },
      { kind: "api-key", raw: "synthetic-first-line\r\nsynthetic-second-line\r\n" },
      { kind: "api-key", raw: "synthetic-first-line\rsynthetic-second-line" },
      { kind: "api-key", raw: `\n${SYNTHETIC_TOKEN_43}` },
      { kind: "password", raw: "synthetic-pass-a\nsynthetic-pass-b" },
      { kind: "password", raw: `\r${SYNTHETIC_PASSWORD}\n` },
    ];

    for (const entry of badInputs) {
      let caught: unknown;
      try {
        await service.createItem(operator, {
          metadata: { kind: entry.kind, title: `bad-${entry.kind}`, tags: [], aliases: [] },
          material: Buffer.from(entry.raw, "utf8"),
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as Error).name).toBe("VaultInvalidMaterialError");
      expect((caught as { reason?: unknown }).reason).toBe("multiline_not_allowed");
      expect((caught as Error).message).not.toContain("synthetic-");
    }

    expect(store.countItems()).toBe(0);
  });

  it("refuses newline-only payloads on api-key, password and secret-text", async () => {
    for (const kind of ["api-key", "password", "secret-text"] as const) {
      for (const raw of ["\n", "\r\n", "\r", "\n\r\n"]) {
        let caught: unknown;
        try {
          await service.createItem(operator, {
            metadata: { kind, title: `blank-${kind}`, tags: [], aliases: [] },
            material: Buffer.from(raw, "utf8"),
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).name).toBe("VaultInvalidMaterialError");
        expect((caught as { reason?: unknown }).reason).toBe("empty_after_trim");
      }
    }

    expect(store.countItems()).toBe(0);
  });

  it("keeps multi-line kinds and multi-line secret-text byte-exact", async () => {
    const exactCases: Array<{ kind: VaultItemKind; raw: string }> = [
      {
        kind: "private-key",
        raw: "-----BEGIN SYNTHETIC KEY-----\nline-one\r\nline-two\n-----END SYNTHETIC KEY-----\n",
      },
      {
        kind: "certificate",
        raw: "-----BEGIN SYNTHETIC CERT-----\nbody-bytes\n-----END SYNTHETIC CERT-----\r\n",
      },
      {
        kind: "secure-note",
        raw: "single-line secure note with trailing lf\n",
      },
      {
        kind: "secure-note",
        raw: "first note line\nsecond note line\r\n",
      },
      {
        kind: "oauth-bundle",
        raw: '{\n  "access": "synthetic-access"\n}\n',
      },
      {
        kind: "credential-bundle",
        raw: '{\n  "client_secret": "synthetic-client"\n}\r\n',
      },
      {
        kind: "secret-text",
        raw: '{\n  "client_id": "synthetic-id"\n}\n',
      },
      {
        kind: "secret-text",
        raw: "\nsynthetic-leading-newline\n",
      },
    ];

    for (const [index, entry] of exactCases.entries()) {
      const sent = Buffer.from(entry.raw, "utf8");
      const created = await service.createItem(operator, {
        metadata: { kind: entry.kind, title: `exact-${index}`, tags: [], aliases: [] },
        material: sent,
      });
      expect(Buffer.compare(await readStoredMaterial(created.id), sent)).toBe(0);

      const rotatedSent = Buffer.from(`${entry.raw}\n`, "utf8");
      const rotated = await service.replaceItem(operator, created.id, {
        metadata: created.metadata,
        material: rotatedSent,
      });
      expect(Buffer.compare(await readStoredMaterial(rotated.id), rotatedSent)).toBe(0);
    }
  });

  it("checks authorization before validating material", async () => {
    const unauthorizedAgent: VaultAuthorizationContext = {
      principalType: "agent",
      principalId: "worker-a",
      agentId: "worker-a",
      consumer: "test",
      purpose: "create without project",
    };

    await expect(
      service.createItem(unauthorizedAgent, {
        metadata: { kind: "api-key", title: "denied", tags: [], aliases: [] },
        material: Buffer.from("line1\nline2", "utf8"),
      }),
    ).rejects.toThrow(VaultAccessDeniedError);
  });

  it("normalizes on replaceForIntegration and kind-changing updateItemMetadata while keeping same-kind metadata edits untouched", async () => {
    // Seed a legacy api-key directly in the store with a trailing LF to prove
    // same-kind metadata edits leave existing material untouched.
    const legacy = await store.createItem({
      metadata: { kind: "api-key", title: "Legacy key", tags: [], aliases: [] },
      material: Buffer.from(`${SYNTHETIC_TOKEN_43}\n`, "utf8"),
    });
    await service.initialize();

    await service.updateItemMetadata(operator, legacy.id, {
      ...legacy.metadata,
      description: "updated description only",
    });
    expect((await readStoredMaterial(legacy.id)).toString("utf8")).toBe(`${SYNTHETIC_TOKEN_43}\n`);

    // Grant integration use and rotate through replaceForIntegration.
    await service.grantItem(operator, {
      itemId: legacy.id,
      principalType: "integration",
      principalId: "provider:synthetic",
      actions: ["use"],
    });
    const integration: VaultAuthorizationContext = {
      principalType: "integration",
      principalId: "provider:synthetic",
      consumer: "provider:synthetic",
      purpose: "rotate token",
    };
    await service.replaceForIntegration(integration, legacy.id, Buffer.from(`${SYNTHETIC_TOKEN_43}-rot\n`, "utf8"));
    expect((await readStoredMaterial(legacy.id)).toString("utf8")).toBe(`${SYNTHETIC_TOKEN_43}-rot`);
    await expect(
      service.replaceForIntegration(integration, legacy.id, Buffer.from("bad\nmultiline", "utf8")),
    ).rejects.toMatchObject({ name: "VaultInvalidMaterialError", reason: "multiline_not_allowed" });

    // Changing a multi-line private-key to api-key is refused.
    const keyItem = await service.createItem(operator, {
      metadata: { kind: "private-key", title: "Multi-line key", tags: [], aliases: [] },
      material: Buffer.from("line-a\nline-b\n", "utf8"),
    });
    await expect(
      service.updateItemMetadata(operator, keyItem.id, { ...keyItem.metadata, kind: "api-key" }),
    ).rejects.toMatchObject({ name: "VaultInvalidMaterialError", reason: "multiline_not_allowed" });

    // Changing a legacy single-line secure-note with trailing LF to api-key trims the trailing LF.
    const noteItem = await service.createItem(operator, {
      metadata: { kind: "secure-note", title: "Single-line note", tags: [], aliases: [] },
      material: Buffer.from(`${SYNTHETIC_TOKEN_43}\n`, "utf8"),
    });
    await service.updateItemMetadata(operator, noteItem.id, { ...noteItem.metadata, kind: "api-key" });
    expect((await readStoredMaterial(noteItem.id)).toString("utf8")).toBe(SYNTHETIC_TOKEN_43);
  });

  it("normalizes across vaultImport (saveAgentImportedVaultCredential) and user-prompt capture (saveUserPromptVaultCredential)", async () => {
    // vaultImport creating an api-key from command stdout (with trailing LF), then rotating without repeating kind.
    const imported = await saveAgentImportedVaultCredential(
      {
        name: "d1-admin-synthetic",
        value: Buffer.from(`${SYNTHETIC_TOKEN_43}\n`, "utf8"),
        agentId: "worker-a",
        projectId: "project-a",
        kind: "api-key",
      },
      { service },
    );
    expect((await readStoredMaterial(imported.item.id)).toString("utf8")).toBe(SYNTHETIC_TOKEN_43);

    const rotated = await saveAgentImportedVaultCredential(
      {
        name: "d1-admin-synthetic",
        value: Buffer.from(`${SYNTHETIC_TOKEN_43}-v2\r\n`, "utf8"),
        agentId: "worker-a",
        projectId: "project-a",
      },
      { service },
    );
    expect(rotated.rotated).toBe(true);
    expect((await readStoredMaterial(rotated.item.id)).toString("utf8")).toBe(`${SYNTHETIC_TOKEN_43}-v2`);

    // vaultImport of a multi-line private-key stays byte-exact.
    const pemBytes = Buffer.from("-----BEGIN SYNTHETIC-----\nabc\n-----END SYNTHETIC-----\n", "utf8");
    const importedKey = await saveAgentImportedVaultCredential(
      {
        name: "deploy-pem-synthetic",
        value: pemBytes,
        agentId: "worker-a",
        projectId: "project-a",
        kind: "private-key",
      },
      { service },
    );
    expect(Buffer.compare(await readStoredMaterial(importedKey.item.id), pemBytes)).toBe(0);

    // vaultImport of embedded newline into api-key is refused.
    await expect(
      saveAgentImportedVaultCredential(
        {
          name: "bad-import-key",
          value: Buffer.from("line-1\nline-2", "utf8"),
          agentId: "worker-a",
          projectId: "project-a",
          kind: "api-key",
        },
        { service },
      ),
    ).rejects.toMatchObject({ name: "VaultInvalidMaterialError", reason: "multiline_not_allowed" });

    // user-prompt capture of password trims trailing CRLF; default secret-text single-line trims LF; multi-line stays exact.
    const capturedPassword = await saveUserPromptVaultCredential(
      {
        name: "panel-pass-synthetic",
        value: Buffer.from(`${SYNTHETIC_PASSWORD}\r\n`, "utf8"),
        projectId: "project-a",
        kind: "password",
      },
      { service, context: { ...operator, projectId: "project-a" } },
    );
    expect((await readStoredMaterial(capturedPassword.item.id)).toString("utf8")).toBe(SYNTHETIC_PASSWORD);

    const capturedSecret = await saveUserPromptVaultCredential(
      {
        name: "single-secret-synthetic",
        value: Buffer.from(`${SYNTHETIC_SECRET_LINE}\n`, "utf8"),
        projectId: "project-a",
      },
      { service, context: { ...operator, projectId: "project-a" } },
    );
    expect((await readStoredMaterial(capturedSecret.item.id)).toString("utf8")).toBe(SYNTHETIC_SECRET_LINE);

    const multiJson = Buffer.from('{\n  "token": "synthetic"\n}\n', "utf8");
    const capturedJson = await saveUserPromptVaultCredential(
      {
        name: "multi-secret-synthetic",
        value: multiJson,
        projectId: "project-a",
      },
      { service, context: { ...operator, projectId: "project-a" } },
    );
    expect(Buffer.compare(await readStoredMaterial(capturedJson.item.id), multiJson)).toBe(0);
  });
});
