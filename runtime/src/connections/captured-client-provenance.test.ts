/**
 * A connection's client secret counts as typed into the secure browser form by its provenance, never by its tags
 * (T-ad5e3b2c7f11). An agent's `exec` `vaultImport` could once tag its own stdout `user-prompt` and `user-supplied`,
 * and every connection setup took either tag as the proof. Against a real Vault: an imported item that carries both
 * tags (as one made before the fix still may) is refused by every setup, and a real capture still connects.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StaticVaultKeyProvider } from "../vault/key-provider.js";
import { VaultService } from "../vault/service.js";
import { VaultStore } from "../vault/store.js";
import type { VaultItemMetadata, VaultStoredItem } from "../vault/types.js";
import { saveUserPromptVaultCredential } from "../vault/user-prompt-vault.js";
import { intentStore } from "./cloud-drive/cloud-drive.test-helpers.js";
import { assertGoogleOAuthClientSource } from "./google-workspace-client.js";
import { CONNECTIONS_PAGE_SESSION } from "./runtime.js";
import { createConnectionService } from "./service.js";

const PAGE_CALLER = { sessionKey: CONNECTIONS_PAGE_SESSION, agentId: "main" };
const OPERATOR = {
  principalType: "operator",
  principalId: "operator-ui",
  consumer: "test",
  purpose: "put an item in Vault as an earlier import left it",
  operator: true,
} as const;
const TENANT = "11111111-2222-3333-4444-555555555555";

/** Each setup that takes a captured client secret, with the options its start needs. */
const SETUPS = [
  { adapter: "dropbox", options: { clientId: "app-key" } },
  { adapter: "onedrive", options: { clientId: "app-key", tenant: "contoso.onmicrosoft.com" } },
  { adapter: "box", options: { clientId: "app-key" } },
  { adapter: "microsoft-365", options: { clientId: "app-key", tenant: TENANT } },
] as const;

describe("a connection's client secret is captured by its provenance, never its tags", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "captured-client-provenance-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 17) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store });
    await vault.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const connections = () =>
    createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: intentStore() as any,
      service: vault,
      env: { PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://tenant.example.test" },
      fetch: vi.fn(async () => new Response("{}", { status: 500 })) as unknown as typeof globalThis.fetch,
    }).runtime;

  /** An agent's `exec "printf <secret>"` import with both capture tags, as the import path stored it before the fix. */
  const forgedImport = async (adapter: string): Promise<VaultStoredItem> => {
    const metadata: VaultItemMetadata = {
      kind: "secret-text",
      exposure: "secure-only",
      title: `${adapter}-app`,
      tags: ["agent-import", "user-prompt", "user-supplied", adapter, "oauth-client"],
      aliases: [`${adapter}-app`],
      provenance: {
        sourceType: "agent-import",
        sourceId: `agent-import:project:project-1:agent:main:${adapter}-app`,
        sourceName: `${adapter}-app`,
        consumers: ["main"],
      },
    };
    const item = await vault.createItem(OPERATOR, {
      metadata,
      material: Buffer.from("agent-chosen-secret"),
      creator: { principalType: "agent", principalId: "main" },
      initialAccess: "creator",
    });
    await vault.grantItem(OPERATOR, {
      itemId: item.id,
      principalType: "agent",
      principalId: "main",
      actions: ["discover", "use", "manage"],
    });
    return item;
  };

  /** What the setup's own capture does: the operator's secret, typed into the form, saved as main's. */
  const capture = async (adapter: string) =>
    await saveUserPromptVaultCredential(
      {
        name: `${adapter}-app`,
        value: "typed-app-secret",
        agentId: "main",
        fieldId: "credentialRef",
        title: `${adapter} app client secret`,
        kind: "credential-bundle",
        tags: [adapter, "oauth-client"],
      },
      { service: vault },
    );

  for (const setup of SETUPS) {
    it(`${setup.adapter}: refuses an agent's import that carries the capture tags`, async () => {
      const item = await forgedImport(setup.adapter);
      await expect(
        connections().start({
          adapter: setup.adapter,
          credentialRef: { source: "vault", provider: "player-one", id: item.id },
          options: setup.options,
          caller: PAGE_CALLER,
        }),
      ).rejects.toThrow(/secure browser capture/u);
    });

    it(`${setup.adapter}: still starts from a secret typed into the capture form`, async () => {
      const saved = await capture(setup.adapter);
      expect(saved.item.metadata.provenance?.sourceType).toBe("user-prompt");
      const started = await connections().start({
        adapter: setup.adapter,
        credentialRef: saved.ref,
        options: setup.options,
        caller: PAGE_CALLER,
      });
      const url = new URL(String(started.authorizationUrl));
      expect(url.searchParams.get("client_id")).toBe("app-key");
      expect(JSON.stringify(started)).not.toContain("typed-app-secret");
    });
  }

  it("google-workspace: the client check reads the capture's provenance, not its tags", async () => {
    const forged = await forgedImport("google-workspace");
    expect(() => assertGoogleOAuthClientSource(forged)).toThrow(/secure browser capture/u);
    const saved = await capture("google-workspace");
    expect(assertGoogleOAuthClientSource(saved.item)).toBe("captured-client");
  });

  it("an item typed into the form passes without the tags; the tags were never the proof", async () => {
    const saved = await capture("dropbox");
    const untagged = await vault.updateItemMetadata(OPERATOR, saved.item.id, {
      ...saved.item.metadata,
      tags: ["dropbox"],
    });
    const started = await connections().start({
      adapter: "dropbox",
      credentialRef: saved.ref,
      options: { clientId: "app-key" },
      caller: PAGE_CALLER,
    });
    expect(untagged.metadata.tags).toEqual(["dropbox"]);
    expect(new URL(String(started.authorizationUrl)).searchParams.get("client_id")).toBe("app-key");
  });
});
